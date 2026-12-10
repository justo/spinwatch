import { describe, expect, test } from 'bun:test';
import { openMemoryDb } from '../../db';
import { enhancedTracingRoutes } from '../../routes/api/enhancedTracing';
import { setRequestedTracing } from '../../db/queries/enhancedTracing';
import { EnhancedTracingSync } from '../../enhancedTracing';
import { ProbeHttpError, type ProbeClient, type ProbeInfo } from '../probe-client';

const info = (requested: boolean | undefined, state: 'off' | 'on' | 'failed' = 'off'): ProbeInfo => ({
	watch_paths: [],
	monitored_devices: [],
	log_level: 'info',
	log_level_boot: 'info',
	enhanced_tracing: requested === undefined ? undefined : { requested, state, since_ms: 1000 },
});

function setup() {
	const db = openMemoryDb();
	const calls: boolean[] = [];
	const warnings: string[] = [];
	let rejection: Error | null = null;
	const probe = {
		setEnhancedTracing: async (enabled: boolean) => {
			calls.push(enabled);
			if (rejection) throw rejection;
		},
	} as unknown as ProbeClient;
	const sync = new EnhancedTracingSync(db, probe, {
		debug() {},
		info() {},
		error() {},
		warn: message => {
			warnings.push(message);
		},
	});
	setRequestedTracing(db, true);
	return {
		sync,
		calls,
		warnings,
		reject: (error: Error | null) => {
			rejection = error;
		},
	};
}

describe('enhanced tracing reconciliation', () => {
	test('replays after a restart and leaves a reported attach failure latched', async () => {
		const { sync, calls } = setup();
		await sync.reconcile(info(false));
		await sync.reconcile(info(true, 'on'));
		await sync.reconcile(info(false));
		await sync.reconcile(info(true, 'failed'));
		await sync.reconcile(info(true, 'failed'));
		expect(calls).toEqual([true, true]);
	});

	test('a 404 is cached until a probe advertises the setting', async () => {
		const { sync, reject, calls, warnings } = setup();
		reject(new ProbeHttpError('missing route', 404));
		await sync.reconcile(info(undefined));
		await sync.reconcile(info(undefined));
		expect(calls).toEqual([true]);
		expect(warnings).toEqual([]);
		reject(null);
		await sync.reconcile(info(false));
		expect(calls).toEqual([true, true]);
	});

	test('a transport failure retries with latched warnings', async () => {
		const { sync, reject, calls, warnings } = setup();
		reject(new Error('probe disconnected'));
		await sync.reconcile(info(false));
		await sync.reconcile(info(false));
		reject(null);
		await sync.reconcile(info(false));
		expect(calls).toEqual([true, true, true]);
		expect(warnings).toHaveLength(1);
	});
});

test('Settings stores a request while the probe is unreachable and DELETE restores off', async () => {
	const db = openMemoryDb();
	const app = enhancedTracingRoutes(new EnhancedTracingSync(db, null));
	const path = '/enhanced-tracing';
	const put = (enabled: unknown) =>
		app.request(path, {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ enabled }),
		});
	expect((await put('true')).status).toBe(400);
	expect(await (await put(true)).json()).toEqual({ requested: true, effective: null });
	expect(await (await app.request(path)).json()).toEqual({ requested: true, effective: null });
	expect(await (await app.request(path, { method: 'DELETE' })).json()).toEqual({ requested: false, effective: null });
	expect(db.query('SELECT enabled FROM enhanced_tracing').get()).toBeNull();
});
