import { describe, test, expect } from 'bun:test';
import { openMemoryDb } from '../../db';
import { CompatTracker } from './compat';
import type { PlatformState, ProbeClient, ProbeInfo } from '../probe-client';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

describe('CompatTracker', () => {
	test('a platform state change while degraded re-fetches the reworded report (#353)', async () => {
		const db = openMemoryDb();
		let state: PlatformState = 'unreachable';
		let fetches = 0;
		const probe = {
			diagnostics: async () => {
				fetches++;
				return {
					ok: false,
					checks: [{ name: 'monitored_devices', required: '', found: '', status: 'fail', detail: state }],
				};
			},
		} as unknown as ProbeClient;
		const tracker = new CompatTracker(db, probe, silent, new AbortController().signal);
		const info = () =>
			({
				watch_paths: [],
				monitored_devices: [],
				log_level: 'info',
				log_level_boot: 'info',
				compat: { ok: false },
				platform: { state, key_configured: true, capabilities: [] },
			}) as ProbeInfo;
		const stored = () =>
			JSON.parse(
				(db.prepare(`SELECT value FROM config WHERE key='probe_compat_checks'`).get() as { value: string }).value,
			)[0].detail;

		await tracker.record(info());
		await tracker.record(info());
		expect(fetches).toBe(1);

		state = 'unauthenticated';
		await tracker.record(info());
		expect(fetches).toBe(2);
		expect(stored()).toBe('unauthenticated');
	});
});
