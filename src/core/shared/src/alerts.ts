// An alert is either rule-derived (raised and cleared by the alerts engine) or
// raised imperatively from code; both share this shape and the same storage
// (#115/#116).

// An alert is either rule-derived (raised/cleared automatically by the alerts
// engine) or raised imperatively from code; both share this one shape and the
// same storage.
export type AlertSeverity = 'critical' | 'warn' | 'info';

export type Alert = {
	id: number;
	key: string; // stable dedup key, e.g. 'topology_change:tank'
	rule: string; // rule id, or an imperative source id for code-raised alerts
	severity: AlertSeverity;
	title: string;
	detail: string | null;
	context: Record<string, unknown> | null; // optional structured extras (pool, disk_id, metrics)
	raised_at: number;
	updated_at: number; // bumped whenever a live condition re-fires or its detail changes
	acked_at: number | null; // null = unacknowledged
	cleared_at: number | null; // null = active
};
