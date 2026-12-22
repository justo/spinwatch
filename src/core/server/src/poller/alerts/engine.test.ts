import { describe, test, expect } from 'bun:test';
import { openMemoryDb, raiseAlert, ackAlert, clearAlertsForRule } from '../../db';
import { listAlerts, alertCounts } from '../../db/queries/alerts';
import { EventStream } from '../../stream';
import { runAlertRules } from './engine';
import type { AlertRule, RuleDraft } from './types';

// A rule that returns a fixed set of drafts, so tests drive the engine directly.
function fixedRule(id: string, drafts: RuleDraft[]): AlertRule {
	return { id, evaluate: () => drafts };
}

const draft = (key: string, extra?: Partial<RuleDraft>): RuleDraft => ({
	key,
	severity: 'warn',
	title: `alert ${key}`,
	...extra,
});

describe('runAlertRules', () => {
	test('raises a rule draft as an active alert with a namespaced key', () => {
		const db = openMemoryDb();
		const res = runAlertRules(db, { rules: [fixedRule('r1', [draft('a')])] });

		expect(res).toEqual({ raised: 1, cleared: 0 });
		const active = listAlerts(db);
		expect(active).toHaveLength(1);
		expect(active[0]!.key).toBe('r1:a');
		expect(active[0]!.rule).toBe('r1');
		expect(active[0]!.cleared_at).toBeNull();
	});

	test('stores the subject and surface, and leaves inline alerts out of the counts', () => {
		const db = openMemoryDb();
		runAlertRules(db, {
			rules: [
				fixedRule('r1', [
					draft('a', { diskId: 7, pool: 'tank', surface: 'inline' }),
					draft('b', { diskId: 7, pool: 'tank' }),
				]),
			],
		});

		const byKey = Object.fromEntries(listAlerts(db).map(a => [a.key, a]));
		expect(byKey['r1:a']).toMatchObject({ disk_id: 7, pool: 'tank', surface: 'inline' });
		expect(byKey['r1:b']).toMatchObject({ disk_id: 7, pool: 'tank', surface: 'global' });
		expect(alertCounts(db)).toEqual({ total: 1, unacked: 1 });
	});

	test('a moved subject counts as a change', () => {
		const db = openMemoryDb();
		runAlertRules(db, { rules: [fixedRule('r1', [draft('a', { pool: 'tank' })])] });
		const res = runAlertRules(db, { rules: [fixedRule('r1', [draft('a', { pool: 'pool2' })])] });

		expect(res.raised).toBe(1);
		expect(listAlerts(db)[0]!.pool).toBe('pool2');
	});

	test('is idempotent — re-running an unchanged rule writes nothing', () => {
		const db = openMemoryDb();
		const rules = [fixedRule('r1', [draft('a')])];
		runAlertRules(db, { rules });
		const second = runAlertRules(db, { rules });

		expect(second).toEqual({ raised: 0, cleared: 0 });
		expect(listAlerts(db)).toHaveLength(1);
	});

	test('clears an alert once the rule stops declaring it', () => {
		const db = openMemoryDb();
		runAlertRules(db, { rules: [fixedRule('r1', [draft('a')])] });
		const res = runAlertRules(db, { rules: [fixedRule('r1', [])], clearDwellSeconds: 0 });

		expect(res).toEqual({ raised: 0, cleared: 1 });
		expect(listAlerts(db)).toHaveLength(0);
		expect(listAlerts(db, { includeCleared: true })).toHaveLength(1);
	});

	test('re-raises a previously-cleared condition as a fresh occurrence', () => {
		const db = openMemoryDb();
		runAlertRules(db, { rules: [fixedRule('r1', [draft('a')])] });
		runAlertRules(db, { rules: [fixedRule('r1', [])], clearDwellSeconds: 0 }); // cleared
		const res = runAlertRules(db, { rules: [fixedRule('r1', [draft('a')])] });

		expect(res).toEqual({ raised: 1, cleared: 0 });
		const active = listAlerts(db);
		expect(active).toHaveLength(1);
		expect(active[0]!.cleared_at).toBeNull();
		expect(active[0]!.acked_at).toBeNull();
	});

	test('updates content and bumps the alert when a draft changes', () => {
		const db = openMemoryDb();
		runAlertRules(db, { rules: [fixedRule('r1', [draft('a', { detail: 'first' })])] });
		const res = runAlertRules(db, { rules: [fixedRule('r1', [draft('a', { detail: 'second' })])] });

		expect(res).toEqual({ raised: 1, cleared: 0 });
		expect(listAlerts(db)[0]!.detail).toBe('second');
	});

	test('reconciles each rule independently — one rule clearing leaves another alone', () => {
		const db = openMemoryDb();
		runAlertRules(db, { rules: [fixedRule('r1', [draft('a')]), fixedRule('r2', [draft('b')])] });
		// r1 clears its alert; r2 still declares its own.
		runAlertRules(db, { rules: [fixedRule('r1', []), fixedRule('r2', [draft('b')])], clearDwellSeconds: 0 });

		const active = listAlerts(db);
		expect(active).toHaveLength(1);
		expect(active[0]!.key).toBe('r2:b');
	});

	test('never touches imperatively-raised alerts (rule id not in the registry)', () => {
		const db = openMemoryDb();
		raiseAlert(db, { key: 'topology_change:tank', rule: 'topology_change', severity: 'critical', title: 'stopped' });
		// Engine runs a real rule; the imperative alert must survive.
		runAlertRules(db, { rules: [fixedRule('r1', [draft('a')])] });
		runAlertRules(db, { rules: [fixedRule('r1', [])], clearDwellSeconds: 0 });

		const keys = listAlerts(db).map(a => a.key);
		expect(keys).toContain('topology_change:tank');
	});

	test('a throwing rule is isolated and does not block others', () => {
		const db = openMemoryDb();
		const bad: AlertRule = {
			id: 'bad',
			evaluate: () => {
				throw new Error('boom');
			},
		};
		const res = runAlertRules(db, { rules: [bad, fixedRule('r1', [draft('a')])], log: { warn: () => {} } });

		expect(res.raised).toBe(1);
		expect(listAlerts(db).map(a => a.key)).toEqual(['r1:a']);
	});

	test('emits an SSE alert event on raise and on clear', () => {
		const db = openMemoryDb();
		const stream = new EventStream();
		const events: string[] = [];
		stream.subscribe((_e, data) => events.push((data as { key: string }).key));

		runAlertRules(db, { rules: [fixedRule('r1', [draft('a')])], stream });
		runAlertRules(db, { rules: [fixedRule('r1', [])], clearDwellSeconds: 0, stream });

		expect(events).toEqual(['r1:a', 'r1:a']);
	});

	test('alertCounts reports active total and unacked', () => {
		const db = openMemoryDb();
		runAlertRules(db, { rules: [fixedRule('r1', [draft('a'), draft('b')])] });
		expect(alertCounts(db)).toEqual({ total: 2, unacked: 2 });
	});
});

describe('clear dwell hysteresis (#125)', () => {
	test('an undeclared alert survives until the dwell elapses, then clears', () => {
		const db = openMemoryDb();
		const t0 = Math.floor(Date.now() / 1000);
		runAlertRules(db, { rules: [fixedRule('r1', [draft('a')])], now: t0 });

		// Condition gone, but within the default dwell (90s at the 30s interval).
		const early = runAlertRules(db, { rules: [fixedRule('r1', [])], now: t0 + 30 });
		expect(early).toEqual({ raised: 0, cleared: 0 });
		expect(listAlerts(db)).toHaveLength(1);

		// Past the dwell → cleared.
		const late = runAlertRules(db, { rules: [fixedRule('r1', [])], now: t0 + 120 });
		expect(late).toEqual({ raised: 0, cleared: 1 });
		expect(listAlerts(db)).toHaveLength(0);
	});

	test('a rule that opts out clears on the first pass it stops declaring', () => {
		const db = openMemoryDb();
		const t0 = Math.floor(Date.now() / 1000);
		const rule = (drafts: RuleDraft[]): AlertRule => ({ ...fixedRule('r1', drafts), clearWithoutDwell: true });
		runAlertRules(db, { rules: [rule([draft('a')])], now: t0 });
		expect(runAlertRules(db, { rules: [rule([])], now: t0 + 1 })).toEqual({ raised: 0, cleared: 1 });
		expect(listAlerts(db)).toHaveLength(0);
	});

	test('a re-declaration inside the dwell refreshes it — no clear, no churn', () => {
		const db = openMemoryDb();
		const t0 = Math.floor(Date.now() / 1000);
		runAlertRules(db, { rules: [fixedRule('r1', [draft('a')])], now: t0 });
		runAlertRules(db, { rules: [fixedRule('r1', [])], now: t0 + 60 }); // blip: absent one pass
		const res = runAlertRules(db, { rules: [fixedRule('r1', [draft('a')])], now: t0 + 90 });

		// Same active row throughout: nothing cleared, nothing re-raised.
		expect(res).toEqual({ raised: 0, cleared: 0 });
		const after = runAlertRules(db, { rules: [fixedRule('r1', [])], now: t0 + 150 });
		expect(after.cleared).toBe(0); // declaration at t0+90 keeps it inside dwell
	});
});

describe('raiseAlert ack semantics (#125)', () => {
	test('a quick clear/re-raise cycle preserves the ack and raised_at (continuation)', () => {
		const db = openMemoryDb();
		const { id } = raiseAlert(db, { key: 'r:x', rule: 'r', severity: 'warn', title: 't' });
		ackAlert(db, id);
		const raisedAt = listAlerts(db)[0]!.raised_at;
		clearAlertsForRule(db, 'r');
		raiseAlert(db, { key: 'r:x', rule: 'r', severity: 'warn', title: 't' }); // re-raise seconds later
		const a = listAlerts(db)[0]!;
		expect(a.acked_at).not.toBeNull();
		expect(a.raised_at).toBe(raisedAt);
	});

	const base = { key: 'r:x', rule: 'r', title: 't' } as const;

	test('severity escalation resets the ack', () => {
		const db = openMemoryDb();
		const { id } = raiseAlert(db, { ...base, severity: 'warn' });
		ackAlert(db, id);
		raiseAlert(db, { ...base, severity: 'critical' });
		expect(listAlerts(db)[0]!.acked_at).toBeNull();
	});

	test('content-only updates and de-escalations keep the ack', () => {
		const db = openMemoryDb();
		const { id } = raiseAlert(db, { ...base, severity: 'critical' });
		ackAlert(db, id);
		raiseAlert(db, { ...base, severity: 'critical', detail: 'more detail' });
		expect(listAlerts(db)[0]!.acked_at).not.toBeNull();
		raiseAlert(db, { ...base, severity: 'warn' });
		expect(listAlerts(db)[0]!.acked_at).not.toBeNull();
	});
});

describe('clearAlertsForRule', () => {
	test('clears every active alert for an imperative source, leaving others alone', () => {
		const db = openMemoryDb();
		raiseAlert(db, { key: 'topology_change:tank', rule: 'topology_change', severity: 'critical', title: 'a' });
		raiseAlert(db, { key: 'topology_change:pool2', rule: 'topology_change', severity: 'critical', title: 'b' });
		raiseAlert(db, { key: 'other:x', rule: 'other', severity: 'warn', title: 'c' });

		expect(clearAlertsForRule(db, 'topology_change')).toBe(2);
		expect(listAlerts(db).map(a => a.key)).toEqual(['other:x']);
		// Idempotent: nothing left to clear.
		expect(clearAlertsForRule(db, 'topology_change')).toBe(0);
	});
});
