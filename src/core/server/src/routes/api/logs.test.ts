import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Hono } from 'hono';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { LogLevelSaveResult, LogLevels, LogsPage } from '@spinwatch/shared';
import { openMemoryDb } from '../../db';
import { getStoredLogLevel, setStoredLogLevel } from '../../db/queries/logLevels';
import { CoreLogger, log } from '../../log';
import { afterDatabaseReplaced, applyStoredCoreLevel } from '../../logLevels';
import type { ProbeClient } from '../../poller/probe-client';
import { clampLimit, logsRoutes } from './logs';

type FakeProbe = { level: string; boot: string; failing: boolean; reports: boolean; pushes: string[] };

function makeApp(opts: { probe?: 'none' | 'ok' | 'failing' | 'old' } = {}) {
	const db = openMemoryDb();
	const state: FakeProbe = {
		level: 'info',
		boot: 'warn',
		failing: opts.probe === 'failing',
		reports: opts.probe !== 'old',
		pushes: [],
	};
	const probe =
		opts.probe === 'none'
			? null
			: ({
					info: async () => {
						if (state.failing) throw new Error('probe /info: connect ENOENT');
						const base = { watch_paths: [], monitored_devices: [] };
						return state.reports ? { ...base, log_level: state.level, log_level_boot: state.boot } : base;
					},
					setLogLevel: async (level: string) => {
						if (state.failing) throw new Error('probe /loglevel: connect ENOENT');
						state.pushes.push(level);
						state.level = level;
					},
				} as unknown as ProbeClient);
	const app = new Hono();
	app.route('/api', logsRoutes(db, probe));
	return { app, db, state };
}

const put = (service: string, body: unknown) =>
	new Request(`http://x/api/log-levels/${service}`, {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});

const del = (service: string) => new Request(`http://x/api/log-levels/${service}`, { method: 'DELETE' });

async function levels(app: Hono): Promise<LogLevels> {
	return (await (await app.fetch(new Request('http://x/api/log-levels'))).json()) as LogLevels;
}

describe('log levels', () => {
	const original = log.getLevel();
	afterEach(() => log.setLevel(original));

	test('GET reports nothing stored, each service at its running and boot level', async () => {
		const { app } = makeApp();
		expect(await levels(app)).toEqual({
			core: { stored: null, current: log.getLevel(), boot: log.bootLevel, report: 'ok' },
			probe: { stored: null, current: 'info', boot: 'warn', report: 'ok' },
		});
	});

	test('a probe that does not answer and one too old to say are told apart', async () => {
		expect((await levels(makeApp({ probe: 'failing' }).app)).probe).toEqual({
			stored: null,
			current: null,
			boot: null,
			report: 'unreachable',
		});
		expect((await levels(makeApp({ probe: 'old' }).app)).probe.report).toBe('unreported');
		expect((await levels(makeApp({ probe: 'none' }).app)).probe.report).toBe('unreachable');
	});

	test('PUT core stores it and applies it to the running logger at once', async () => {
		const { app, db } = makeApp();
		const resp = await app.fetch(put('core', { level: 'debug' }));
		expect(resp.status).toBe(200);
		const body = (await resp.json()) as LogLevelSaveResult;
		expect(body.core).toMatchObject({ stored: 'debug', current: 'debug' });
		expect(body.delivered).toBe(true);
		expect(log.getLevel()).toBe('debug');
		expect(getStoredLogLevel(db, 'core')).toBe('debug');
	});

	test('PUT probe stores it and pushes it to the probe', async () => {
		const { app, db, state } = makeApp();
		const body = (await (await app.fetch(put('probe', { level: 'WARN' }))).json()) as LogLevelSaveResult;
		expect(state.pushes).toEqual(['warn']);
		expect(body).toMatchObject({ delivered: true, probe: { stored: 'warn', current: 'warn' } });
		expect(getStoredLogLevel(db, 'probe')).toBe('warn');
	});

	test('a probe that cannot take it still has it stored, for the poll loop to replay', async () => {
		for (const probe of ['failing', 'none'] as const) {
			const { app, db } = makeApp({ probe });
			const resp = await app.fetch(put('probe', { level: 'debug' }));
			expect(resp.status).toBe(200);
			expect(((await resp.json()) as LogLevelSaveResult).delivered).toBe(false);
			expect(getStoredLogLevel(db, 'probe')).toBe('debug');
		}
	});

	test('rejects an unknown level or service and stores nothing', async () => {
		const { app, db } = makeApp();
		expect((await app.fetch(put('probe', { level: 'verbose' }))).status).toBe(400);
		expect((await app.fetch(put('probe', {}))).status).toBe(400);
		expect((await app.fetch(put('ui', { level: 'debug' }))).status).toBe(404);
		expect((await app.fetch(del('ui'))).status).toBe(404);
		expect(getStoredLogLevel(db, 'probe')).toBeNull();
	});

	test('DELETE core forgets the level and returns the logger to its LOG_LEVEL', async () => {
		const { app, db } = makeApp();
		await app.fetch(put('core', { level: 'debug' }));
		const body = (await (await app.fetch(del('core'))).json()) as LogLevelSaveResult;
		expect(getStoredLogLevel(db, 'core')).toBeNull();
		expect(log.getLevel()).toBe(log.bootLevel);
		expect(body).toMatchObject({ delivered: true, core: { stored: null, current: log.bootLevel } });
	});

	test("DELETE probe pushes the probe's own boot level back", async () => {
		const { app, db, state } = makeApp();
		await app.fetch(put('probe', { level: 'debug' }));
		const body = (await (await app.fetch(del('probe'))).json()) as LogLevelSaveResult;
		expect(getStoredLogLevel(db, 'probe')).toBeNull();
		expect(state.pushes).toEqual(['debug', 'warn']);
		expect(body).toMatchObject({ delivered: true, probe: { stored: null, current: 'warn', boot: 'warn' } });
	});

	test('DELETE probe sends nothing when the probe already runs at its boot level', async () => {
		const { app, state } = makeApp();
		state.level = 'warn';
		const body = (await (await app.fetch(del('probe'))).json()) as LogLevelSaveResult;
		expect(state.pushes).toEqual([]);
		expect(body.delivered).toBe(true);
	});

	test('DELETE probe with no probe to tell is stored but not delivered', async () => {
		for (const probe of ['none', 'old', 'failing'] as const) {
			const { app, db } = makeApp({ probe });
			setStoredLogLevel(db, 'probe', 'debug');
			const body = (await (await app.fetch(del('probe'))).json()) as LogLevelSaveResult;
			expect(body.delivered).toBe(false);
			expect(getStoredLogLevel(db, 'probe')).toBeNull();
		}
	});

	test("a stored core level outranks LOG_LEVEL at boot, and its absence falls back to the logger's own boot level", () => {
		const db = openMemoryDb();
		const logger = new CoreLogger('warn', []);
		setStoredLogLevel(db, 'core', 'error');
		applyStoredCoreLevel(db, logger);
		expect(logger.getLevel()).toBe('error');

		db.prepare('DELETE FROM log_levels').run();
		applyStoredCoreLevel(db, logger);
		expect(logger.getLevel()).toBe('warn');
	});
});

describe('afterDatabaseReplaced', () => {
	test('re-reads the core level even when renewing the poller throws', () => {
		const db = openMemoryDb();
		const logger = new CoreLogger('info', []);
		setStoredLogLevel(db, 'core', 'debug');
		const hook = afterDatabaseReplaced(
			db,
			() => {
				throw new Error('no session to renew');
			},
			logger,
		);
		expect(hook).toThrow('no session to renew');
		expect(logger.getLevel()).toBe('debug');
	});
});

describe('clampLimit', () => {
	test('keeps a page between one line and the maximum, defaulting junk', () => {
		expect(clampLimit('-5')).toBe(1);
		expect(clampLimit('0')).toBe(1);
		expect(clampLimit('99999')).toBe(5000);
		expect(clampLimit('abc')).toBe(100);
		expect(clampLimit(undefined)).toBe(100);
		expect(clampLimit('250')).toBe(250);
	});
});
describe('GET /api/logs', () => {
	let dir: string;
	const origLogDir = process.env.LOG_DIR;
	const line = (s: number, level: string, msg: string) =>
		JSON.stringify({ time: `2026-06-25T04:00:0${s}.000Z`, level, msg });

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'spinwatch-logs-route-'));
		process.env.LOG_DIR = dir;
		writeFileSync(join(dir, 'probe.log'), [line(1, 'INFO', 'p1'), line(3, 'WARN', 'p3')].join('\n') + '\n');
		writeFileSync(join(dir, 'core.log'), [line(2, 'INFO', 'c2'), line(4, 'ERROR', 'c4')].join('\n') + '\n');
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
		if (origLogDir === undefined) delete process.env.LOG_DIR;
		else process.env.LOG_DIR = origLogDir;
	});

	async function page(qs: string): Promise<LogsPage> {
		const { app } = makeApp({ probe: 'none' });
		const resp = await app.fetch(new Request(`http://x/api/logs${qs}`));
		expect(resp.status).toBe(200);
		return (await resp.json()) as LogsPage;
	}

	test('merges both sources, newest first, tagged by source', async () => {
		const body = await page('');
		expect(body.entries.map(e => `${e.source}:${e.msg}`)).toEqual(['core:c4', 'probe:p3', 'core:c2', 'probe:p1']);
	});

	test('filters by source and level server-side', async () => {
		expect((await page('?source=probe')).entries.map(e => e.msg)).toEqual(['p3', 'p1']);
		expect((await page('?source=core&level=error')).entries.map(e => e.msg)).toEqual(['c4']);
		expect((await page('?source=all&level=warn')).entries.map(e => e.msg)).toEqual(['p3']);
	});

	test('pages with next_cursor across both files', async () => {
		const first = await page('?limit=3');
		expect(first.has_more).toBe(true);
		const rest = await page(`?limit=3&cursor=${first.next_cursor}`);
		expect([...first.entries, ...rest.entries].map(e => e.msg)).toEqual(['c4', 'p3', 'c2', 'p1']);
		expect(rest.has_more).toBe(false);
	});

	test('a negative limit returns one line, not the whole history', async () => {
		const body = await page('?limit=-1');
		expect(body.entries.map(e => e.msg)).toEqual(['c4']);
		expect(body.has_more).toBe(true);
	});

	test('an unknown source is a 400', async () => {
		const { app } = makeApp({ probe: 'none' });
		expect((await app.fetch(new Request('http://x/api/logs?source=ui'))).status).toBe(400);
	});

	test('/probe/logs keeps answering for the probe alone', async () => {
		const { app } = makeApp({ probe: 'none' });
		const body = (await (await app.fetch(new Request('http://x/api/probe/logs'))).json()) as LogsPage;
		expect(body.entries.map(e => e.msg)).toEqual(['p3', 'p1']);
	});

	test('download merges both sources by default and names the file after a single source', async () => {
		const { app } = makeApp({ probe: 'none' });
		const both = await app.fetch(new Request('http://x/api/logs/download'));
		expect(both.headers.get('Content-Disposition')).toContain('spinwatch-');
		const msgs = (await both.text())
			.trim()
			.split('\n')
			.map(l => JSON.parse(l) as { msg: string; source: string });
		expect(msgs.map(m => `${m.source}:${m.msg}`)).toEqual(['probe:p1', 'core:c2', 'probe:p3', 'core:c4']);

		const core = await app.fetch(new Request('http://x/api/logs/download?source=core'));
		expect(core.headers.get('Content-Disposition')).toContain('core-');
	});
});
