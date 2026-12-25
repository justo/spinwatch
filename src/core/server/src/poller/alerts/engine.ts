import type { Database } from 'bun:sqlite';
import type { Alert } from '@spinwatch/shared';
import type { EventStream } from '../../stream';
import { getConfig, raiseAlert, clearAlert } from '../../db';
import { getAlert, getAlertByKey, activeAlertsForRule } from '../../db/queries/alerts';
import { rules as defaultRules } from './rules';
import { errString } from '../../log';
import type { AlertRule, AlertContext } from './types';

type Logger = { warn: (msg: string, fields?: Record<string, unknown>) => void };

export type RunAlertsOptions = {
	stream?: EventStream; // emits an 'alert' event on every raise/change/clear
	onRaised?: (alert: Alert) => void; // only when an alert becomes active, not when its content changes
	rules?: AlertRule[]; // override for tests; defaults to the registry
	now?: number; // unix seconds; defaults to wall clock
	log?: Logger;
	pollIntervalSeconds?: number;
	clearDwellSeconds?: number; // override for tests; defaults to max(3 × poll interval, 90)
};

// Clear hysteresis (#125): an active alert whose rule stops declaring it is
// cleared only after the declaration has been stale this long — several poll
// intervals, floored. A condition hovering at a threshold (or a rule briefly
// suppressed by a probe blip) therefore holds one alert steady instead of
// churning raise/clear/ack.
const CLEAR_DWELL_INTERVALS = 3;
const MIN_CLEAR_DWELL_SECONDS = 90;

// runAlertRules evaluates every rule once and reconciles the DB to match:
//   • raise/update each rule's drafts (keyed `${rule.id}:${localKey}`)
//   • clear the rule's previously-active alerts no longer declared this pass
// Reconciliation is scoped to each rule's own alerts. Imperatively raised alerts
// (rule ids outside the registry) are never touched here.
//
// Each 'alert' SSE event carries the full current Alert row. Returns raise/clear
// counts for logging.
export function runAlertRules(db: Database, opts: RunAlertsOptions = {}): { raised: number; cleared: number } {
	const rules = opts.rules ?? defaultRules;
	const ctx: AlertContext = {
		db,
		config: getConfig(db),
		now: opts.now ?? Math.floor(Date.now() / 1000),
		pollIntervalSeconds: opts.pollIntervalSeconds,
	};

	let raised = 0;
	let cleared = 0;

	for (const rule of rules) {
		let drafts;
		try {
			drafts = rule.evaluate(ctx);
		} catch (e) {
			// A broken rule must not take down the pass (or the poll loop).
			opts.log?.warn('alert rule evaluation failed', {
				rule: rule.id,
				err: errString(e),
			});
			continue;
		}

		const superseding = rule.supersededBy?.flatMap(id => activeAlertsForRule(db, id)) ?? [];
		const superseded = (diskId: number | null | undefined, pool: string | null | undefined) =>
			diskId != null && superseding.some(a => a.disk_id === diskId || (a.disk_id === null && pool && a.pool === pool));
		const desired = new Set<string>();
		for (const d of drafts) {
			if (superseded(d.diskId, d.pool)) continue;
			const key = `${rule.id}:${d.key}`;
			desired.add(key);
			const res = raiseAlert(
				db,
				{
					key,
					rule: rule.id,
					severity: d.severity,
					title: d.title,
					detail: d.detail ?? null,
					context: d.context ?? null,
					diskId: d.diskId ?? null,
					pool: d.pool ?? null,
					surface: d.surface,
				},
				ctx.now,
			);
			if (res.created || res.changed) {
				raised++;
				const a = opts.stream || opts.onRaised ? getAlert(db, res.id) : null;
				if (a) {
					opts.stream?.emit('alert', a);
					if (res.created) opts.onRaised?.(a);
				}
			}
		}

		// A superseding alert takes over immediately. Ordinary clears wait for the dwell window (#125).
		const dwell =
			opts.clearDwellSeconds ?? Math.max(CLEAR_DWELL_INTERVALS * pollInterval(ctx.config), MIN_CLEAR_DWELL_SECONDS);
		for (const { key, last_declared_at, disk_id, pool } of activeAlertsForRule(db, rule.id)) {
			if (desired.has(key)) continue;
			if (!rule.clearWithoutDwell && ctx.now - last_declared_at < dwell && !superseded(disk_id, pool)) continue;
			if (clearAlert(db, key)) {
				cleared++;
				if (opts.stream) {
					const a = getAlertByKey(db, key);
					if (a) opts.stream.emit('alert', a);
				}
			}
		}
	}

	return { raised, cleared };
}

function pollInterval(config: Record<string, string>): number {
	const n = parseInt(config.poll_interval_seconds ?? '', 10);
	return Number.isFinite(n) && n > 0 ? n : 30;
}
