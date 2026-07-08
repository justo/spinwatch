import type { Database } from 'bun:sqlite';
import type { EventStream } from '../../stream';
import { getConfig, raiseAlert, clearAlert } from '../../db';
import { getAlert, getAlertByKey, activeAlertKeysForRule } from '../../db/queries/alerts';
import { rules as defaultRules } from './rules';
import type { AlertRule, AlertContext } from './types';

type Logger = { warn: (msg: string, fields?: Record<string, unknown>) => void };

export type RunAlertsOptions = {
	stream?: EventStream; // emits an 'alert' event on every raise/change/clear
	rules?: AlertRule[]; // override for tests; defaults to the registry
	now?: number; // unix seconds; defaults to wall clock
	log?: Logger;
};

// runAlertRules evaluates every rule once and reconciles the DB to match:
//   • raise/update each rule's drafts (keyed `${rule.id}:${localKey}`)
//   • clear the rule's previously-active alerts no longer declared this pass
// Reconcile is scoped per rule via the `rule` column, so rules are independent
// and a rule returning [] (e.g. disabled) clears its own alerts. Imperatively
// raised alerts (rule ids not in the registry) are never touched here.
//
// Each 'alert' SSE event carries the full current Alert row. Returns raise/clear
// counts for logging.
export function runAlertRules(db: Database, opts: RunAlertsOptions = {}): { raised: number; cleared: number } {
	const rules = opts.rules ?? defaultRules;
	const ctx: AlertContext = { db, config: getConfig(db), now: opts.now ?? Math.floor(Date.now() / 1000) };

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
				err: e instanceof Error ? e.message : String(e),
			});
			continue;
		}

		const desired = new Set<string>();
		for (const d of drafts) {
			const key = `${rule.id}:${d.key}`;
			desired.add(key);
			const res = raiseAlert(db, {
				key,
				rule: rule.id,
				severity: d.severity,
				title: d.title,
				detail: d.detail ?? null,
				context: d.context ?? null,
			});
			if (res.created || res.changed) {
				raised++;
				if (opts.stream) {
					const a = getAlert(db, res.id);
					if (a) opts.stream.emit('alert', a);
				}
			}
		}

		// Clear this rule's active alerts that it no longer declares.
		for (const key of activeAlertKeysForRule(db, rule.id)) {
			if (desired.has(key)) continue;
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
