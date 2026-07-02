import type { AlertRule, AlertContext, RuleDraft } from '../types';

// Raises a warning for any drive that woke more than the configured threshold
// within the configured window. Per-disk (via wake_event_disks) so the alert
// names the offending drive, e.g. "High wake frequency on tank-1". Self-gates on
// alert_wake_freq_enabled.
export const highWakeFrequencyRule: AlertRule = {
	id: 'high_wake_frequency',
	evaluate(ctx: AlertContext): RuleDraft[] {
		if ((ctx.config.alert_wake_freq_enabled ?? 'true') === 'false') return [];

		const threshold = intOr(ctx.config.alert_wake_freq_threshold, 100);
		const windowSeconds = intOr(ctx.config.alert_wake_freq_window_seconds, 86_400);
		const since = ctx.now - windowSeconds;

		const rows = ctx.db
			.prepare(`
        SELECT wed.disk_id AS disk_id,
               COALESCE(d.label, pm.device, 'disk ' || wed.disk_id) AS name,
               COUNT(*) AS wakes
        FROM wake_event_disks wed
        JOIN wake_events we ON we.id = wed.wake_event_id
        JOIN disks d ON d.id = wed.disk_id
        LEFT JOIN pool_memberships pm ON pm.disk_id = wed.disk_id AND pm.left_at IS NULL
        WHERE we.woken_at >= ?
        GROUP BY wed.disk_id
        HAVING wakes >= ?
      `)
			.all(since, threshold) as { disk_id: number; name: string; wakes: number }[];

		const hrs = Math.round(windowSeconds / 3600);
		return rows.map(r => ({
			key: String(r.disk_id),
			severity: 'warn' as const,
			title: `High wake frequency on ${r.name}`,
			detail: `${r.wakes} wakes in ${hrs}h · threshold ${threshold}/${hrs}h`,
			context: { disk_id: r.disk_id, wakes: r.wakes, threshold, window_seconds: windowSeconds },
		}));
	},
};

function intOr(v: string | undefined, fallback: number): number {
	if (!v) return fallback;
	const n = parseInt(v, 10);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}
