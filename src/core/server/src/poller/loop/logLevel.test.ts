import { describe, test, expect } from 'bun:test';
import { openMemoryDb } from '../../db';
import { setStoredLogLevel } from '../../db/queries/logLevels';
import { ProbeLogLevelSync } from './logLevel';
import type { ProbeClient, ProbeInfo } from '../probe-client';

function recordingProbe() {
	const pushes: string[] = [];
	let failure: string | null = null;
	const probe = {
		setLogLevel: async (level: string) => {
			if (failure) throw new Error(failure);
			pushes.push(level);
		},
	} as unknown as ProbeClient;
	return { probe, pushes, fail: (reason: string | null) => (failure = reason) };
}

function recordingLog() {
	const lines: Array<[string, string]> = [];
	const at = (level: string) => (msg: string) => void lines.push([level, msg]);
	return { lines, log: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') } };
}

const info = (log_level?: string, log_level_boot?: string): ProbeInfo => ({
	watch_paths: [],
	monitored_devices: [],
	...(log_level === undefined ? {} : { log_level }),
	...(log_level_boot === undefined ? {} : { log_level_boot }),
});

function setup() {
	const db = openMemoryDb();
	const probe = recordingProbe();
	const logs = recordingLog();
	const sync = new ProbeLogLevelSync(db, probe.probe, logs.log, new AbortController().signal);
	return { db, sync, ...probe, ...logs };
}

describe('replaying the stored probe log level', () => {
	test('leaves the probe alone while nothing is stored and it runs at its own LOG_LEVEL', async () => {
		const { sync, pushes } = setup();
		await sync.reconcile(info('info', 'info'));
		await sync.reconcile(info('info'));
		await sync.reconcile(info());
		expect(pushes).toEqual([]);
	});

	test('with nothing stored, a probe off its boot level is put back on it', async () => {
		const { sync, pushes } = setup();
		// A cleared setting, or a reset that dropped the row.
		await sync.reconcile(info('debug', 'warn'));
		await sync.reconcile(info('warn', 'warn'));
		expect(pushes).toEqual(['warn']);
	});

	test('the stored level wins over the boot level', async () => {
		const { db, sync, pushes } = setup();
		setStoredLogLevel(db, 'probe', 'debug');
		await sync.reconcile(info('warn', 'warn'));
		expect(pushes).toEqual(['debug']);
	});

	test('a failure that clears without a push of ours still says it recovered', async () => {
		const { db, sync, fail, lines } = setup();
		setStoredLogLevel(db, 'probe', 'debug');
		fail('probe /loglevel: status 503');
		await sync.reconcile(info('info'));
		// Someone else set it; the probe now matches without our push landing.
		await sync.reconcile(info('debug'));
		fail(null);
		await sync.reconcile(info('info'));
		expect(lines.filter(([level]) => level === 'warn')).toHaveLength(1);
		expect(lines.map(([, msg]) => msg)).toContain('probe accepted its log level again');
	});

	test('pushes when the probe reports a different level', async () => {
		const { db, sync, pushes } = setup();
		setStoredLogLevel(db, 'probe', 'debug');
		await sync.reconcile(info('info'));
		expect(pushes).toEqual(['debug']);
	});

	test('does not push while the probe already runs at the stored level', async () => {
		const { db, sync, pushes } = setup();
		setStoredLogLevel(db, 'probe', 'debug');
		for (let tick = 0; tick < 5; tick++) await sync.reconcile(info('debug'));
		expect(pushes).toEqual([]);
	});

	test('a probe restart that comes back on its env LOG_LEVEL is corrected on the next tick', async () => {
		const { db, sync, pushes } = setup();
		setStoredLogLevel(db, 'probe', 'warn');
		await sync.reconcile(info('info'));
		await sync.reconcile(info('warn'));
		await sync.reconcile(info('warn'));
		// Restarted.
		await sync.reconcile(info('info'));
		await sync.reconcile(info('warn'));
		expect(pushes).toEqual(['warn', 'warn']);
	});

	test('a new saved level is pushed on the next tick', async () => {
		const { db, sync, pushes } = setup();
		setStoredLogLevel(db, 'probe', 'debug');
		await sync.reconcile(info('info'));
		setStoredLogLevel(db, 'probe', 'error');
		await sync.reconcile(info('debug'));
		expect(pushes).toEqual(['debug', 'error']);
	});

	test('a probe that does not report its level gets one push per stored value, not one per tick', async () => {
		const { db, sync, pushes } = setup();
		setStoredLogLevel(db, 'probe', 'debug');
		await sync.reconcile(info());
		await sync.reconcile(info());
		setStoredLogLevel(db, 'probe', 'info');
		await sync.reconcile(info());
		await sync.reconcile(info());
		expect(pushes).toEqual(['debug', 'info']);
	});

	test('a failing push retries each tick, warns once, and says when it lands', async () => {
		const { db, sync, pushes, fail, lines } = setup();
		setStoredLogLevel(db, 'probe', 'debug');
		fail('probe /loglevel: status 503');
		await sync.reconcile(info('info'));
		await sync.reconcile(info('info'));
		await sync.reconcile(info('info'));
		expect(lines.filter(([level]) => level === 'warn')).toHaveLength(1);
		expect(lines.filter(([level]) => level === 'debug')).toHaveLength(2);

		fail(null);
		await sync.reconcile(info('info'));
		expect(pushes).toEqual(['debug']);
		expect(lines.map(([, msg]) => msg)).toContain('probe accepted its log level again');
	});
});
