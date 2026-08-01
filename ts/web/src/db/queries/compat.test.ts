import { describe, test, expect } from 'bun:test';
import { openMemoryDb } from '../index';
import { getProbeCompat } from './compat';

function setConfig(db: ReturnType<typeof openMemoryDb>, key: string, value: string) {
	db.prepare(
		`INSERT INTO config (key, value, updated_at) VALUES (?, ?, unixepoch())
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
	).run(key, value);
}

const check = {
	name: 'zfs',
	required: '>=2.3.0',
	found: '2.2.2',
	status: 'fail' as const,
	detail: 'the host has zfs 2.2.2 but the probe needs >= 2.3.0',
};

describe('getProbeCompat', () => {
	// No verdict is not a failing verdict — a probe predating #33 must not put
	// the UI into a diagnostics view.
	test('reports null when the probe has never reported', () => {
		expect(getProbeCompat(openMemoryDb())).toEqual({ ok: null, checks: [] });
	});

	test('reports a passing verdict', () => {
		const db = openMemoryDb();
		setConfig(db, 'probe_compat_ok', '1');
		setConfig(db, 'probe_compat_checks', '[]');
		expect(getProbeCompat(db)).toEqual({ ok: true, checks: [] });
	});

	test('reports a failing verdict with its checks', () => {
		const db = openMemoryDb();
		setConfig(db, 'probe_compat_ok', '0');
		setConfig(db, 'probe_compat_checks', JSON.stringify([check]));
		const got = getProbeCompat(db);
		expect(got.ok).toBe(false);
		expect(got.checks).toHaveLength(1);
		expect(got.checks[0]!.detail).toContain('2.3.0');
	});

	test('a corrupt check list still yields the verdict', () => {
		const db = openMemoryDb();
		setConfig(db, 'probe_compat_ok', '0');
		setConfig(db, 'probe_compat_checks', 'not json{');
		expect(getProbeCompat(db)).toEqual({ ok: false, checks: [] });
	});
});
