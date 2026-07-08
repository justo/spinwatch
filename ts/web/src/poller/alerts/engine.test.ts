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
		const res = runAlertRules(db, { rules: [fixedRule('r1', [])] });

		expect(res).toEqual({ raised: 0, cleared: 1 });
		expect(listAlerts(db)).toHaveLength(0);
		expect(listAlerts(db, { includeCleared: true })).toHaveLength(1);
	});

	test('re-raises a previously-cleared condition as a fresh occurrence', () => {
		const db = openMemoryDb();
		runAlertRules(db, { rules: [fixedRule('r1', [draft('a')])] });
		runAlertRules(db, { rules: [fixedRule('r1', [])] }); // cleared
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
		runAlertRules(db, { rules: [fixedRule('r1', []), fixedRule('r2', [draft('b')])] });

		const active = listAlerts(db);
		expect(active).toHaveLength(1);
		expect(active[0]!.key).toBe('r2:b');
	});

	test('never touches imperatively-raised alerts (rule id not in the registry)', () => {
		const db = openMemoryDb();
		raiseAlert(db, { key: 'topology_change:tank', rule: 'topology_change', severity: 'critical', title: 'stopped' });
		// Engine runs a real rule; the imperative alert must survive.
		runAlertRules(db, { rules: [fixedRule('r1', [draft('a')])] });
		runAlertRules(db, { rules: [fixedRule('r1', [])] });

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
		runAlertRules(db, { rules: [fixedRule('r1', [])], stream });

		expect(events).toEqual(['r1:a', 'r1:a']);
	});

	test('alertCounts reports active total and unacked', () => {
		const db = openMemoryDb();
		runAlertRules(db, { rules: [fixedRule('r1', [draft('a'), draft('b')])] });
		expect(alertCounts(db)).toEqual({ total: 2, unacked: 2 });
	});
});

describe('raiseAlert ack semantics (#125)', () => {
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
