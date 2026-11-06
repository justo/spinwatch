import { describe, expect, test } from 'bun:test';
import type { RemedyState } from '@spinwatch/shared';
import { openMemoryDb } from '../../../db';
import { writeRemedyStatus } from '../../../db/queries/remedyStatus';
import { runAlertRules } from '../engine';
import type { AlertContext } from '../types';
import { TAGGED_STALE_SECONDS } from '../../loop/remedy-status';
import { remedyLapsedRule } from './remedyLapsed';

const NOW = Math.floor(Date.now() / 1000);
type Db = ReturnType<typeof openMemoryDb>;

const fresh = { probe_last_contact: String(NOW) };
const ctx = (db: Db, config: Record<string, string> = fresh): AlertContext => ({ db, config, now: NOW });

function status(db: Db, state: RemedyState, at = NOW - 600, id = 'truenas-spindown') {
	writeRemedyStatus(
		db,
		id as 'truenas-spindown',
		{
			state,
			summary: 'It was in effect, but the temperature driver is loaded again.',
			facts: [],
			in_effect: null,
			confirmed: false,
		},
		{ inEffectAt: NOW - 9000, completeAt: NOW - 9000, loadedSeenAt: NOW - 9000 },
		at,
	);
}

describe('remedyLapsedRule', () => {
	test('a lapsed remedy raises one warning naming it and what changed', () => {
		const db = openMemoryDb();
		status(db, 'lapsed');
		const drafts = remedyLapsedRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]).toMatchObject({
			key: 'truenas-spindown',
			severity: 'warn',
			title: 'System change lapsed: TrueNAS 25.10 spin-down workaround',
			context: { remedy: 'truenas-spindown', since: NOW - 600 },
		});
		expect(drafts[0]!.detail).toContain('the temperature driver is loaded again');
		expect(drafts[0]!.detail).toContain('System changes');
	});

	for (const s of [
		'not_applied',
		'applied_by_hand',
		'applied_by_spinwatch',
		'partial',
		'drifted',
		'unknown',
	] as const) {
		test(`${s} raises nothing`, () => {
			const db = openMemoryDb();
			status(db, s);
			expect(remedyLapsedRule.evaluate(ctx(db))).toEqual([]);
		});
	}

	test('never checked raises nothing', () => {
		expect(remedyLapsedRule.evaluate(ctx(openMemoryDb()))).toEqual([]);
	});

	test('silent with the kill switch off', () => {
		const db = openMemoryDb();
		status(db, 'lapsed');
		expect(remedyLapsedRule.evaluate(ctx(db, { ...fresh, system_changes_enabled: 'false' }))).toEqual([]);
	});

	test('silent while the probe is unreachable: probe_unreachable covers it', () => {
		const db = openMemoryDb();
		status(db, 'lapsed');
		expect(remedyLapsedRule.evaluate(ctx(db, { probe_last_contact: String(NOW - 3600) }))).toEqual([]);
	});

	test('silent in diagnostic mode: the probe answers but records nothing', () => {
		const db = openMemoryDb();
		status(db, 'lapsed');
		expect(remedyLapsedRule.evaluate(ctx(db, { ...fresh, probe_compat_ok: '0' }))).toEqual([]);
	});

	test('a verdict the loop stopped renewing raises nothing', () => {
		const db = openMemoryDb();
		status(db, 'lapsed', NOW - TAGGED_STALE_SECONDS - 1);
		expect(remedyLapsedRule.evaluate(ctx(db))).toEqual([]);
	});

	test('a row for a remedy this build no longer knows raises nothing', () => {
		const db = openMemoryDb();
		status(db, 'lapsed', NOW, 'retired-remedy');
		expect(remedyLapsedRule.evaluate(ctx(db))).toEqual([]);
	});

	test('through the engine: raised on lapse, cleared once restored, nothing re-applied', () => {
		const db = openMemoryDb();
		db.prepare("INSERT INTO config (key, value) VALUES ('probe_last_contact', ?)").run(String(NOW));
		status(db, 'lapsed');
		runAlertRules(db, { rules: [remedyLapsedRule] });
		const active = () =>
			db.prepare("SELECT key FROM alerts WHERE rule = 'remedy_lapsed' AND cleared_at IS NULL").all() as {
				key: string;
			}[];
		expect(active().map(a => a.key)).toEqual(['remedy_lapsed:truenas-spindown']);
		status(db, 'applied_by_hand', NOW);
		runAlertRules(db, { rules: [remedyLapsedRule], clearDwellSeconds: 0 });
		expect(active()).toEqual([]);
	});
});
