import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { DiagnosticReportRequest } from '@spinwatch/shared';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryDb, registerDisk, insertWake } from '../../db';
import { stampCaptureStatus } from '../../db/queries/captureCoverage';
import { recordCaptureDrain } from '../../db/queries/captureSpans';
import { stampProbeContact } from '../../db/queries/probeSensors';
import { EventStream } from '../../stream';
import { apiRoutes } from './index';

let db: ReturnType<typeof openMemoryDb>;
beforeEach(() => {
	db = openMemoryDb();
});
afterEach(() => db.close());

function request(body: unknown) {
	return new Request('http://localhost/diagnostics/report', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
}

test('exports only selected evidence and links it without exposing stored identifiers', async () => {
	const app = apiRoutes(db, new EventStream());
	const now = Math.floor(Date.now() / 1000);
	const device = '/dev/fictional-diagnostic-device';
	const pool = 'fictional-private-pool';
	const dataset = `${pool}/fictional-private-dataset`;
	const name = 'fictional-private-process';
	const serial = 'fictional-diagnostic-serial';
	const model = 'fictional-unknown-model';
	const command = 'fictional-private-command';
	const hash = 'fictional-private-identity-hash';
	const invalidMetric = 'fictional-string-in-numeric-column';
	const diskId = registerDisk(db, { device, pool, model, serial }, now - 600);
	registerDisk(db, { device, pool, model, serial }, now);
	db.run(
		`INSERT INTO attribution_identities (id, identity_hash, raw_process, command_line, first_seen, last_seen)
		 VALUES (73, ?, ?, ?, ?, ?)`,
		[hash, name, command, now - 120, now - 60],
	);
	const { wakeEventId } = insertWake(db, {
		device,
		pool,
		woken_at: now - 120,
		attributions: [
			{
				process_name: name,
				pool,
				source: 'disk_read',
				is_primary: true,
				dataset,
				confidence: 'high',
				read_count: 4,
				write_count: 0,
				first_event_at: now - 123,
				last_event_at: now - 121,
			},
		],
	});
	insertWake(db, { device, pool, woken_at: now - 8 * 86_400 });
	db.run('UPDATE wake_attributions SET identity_id = 73 WHERE wake_event_id = ?', [wakeEventId]);
	db.run('UPDATE wake_event_disks SET io_reads = ? WHERE wake_event_id = ? AND disk_id = ?', [
		invalidMetric,
		wakeEventId,
		diskId,
	]);
	db.run(
		`INSERT INTO io_sessions (process_name, pool, dataset, identity_id, started_at, ended_at, capture_kind)
		 VALUES (?, ?, ?, 73, ?, ?, 'ebpf_activity')`,
		[name, pool, dataset, now - 300, now - 120],
	);
	const reason = 'fictional-private-fallback-reason';
	db.run("UPDATE config SET updated_at = ? WHERE key = 'continuous_attribution_enabled'", [now - 600]);
	stampProbeContact(db, now, undefined);
	stampCaptureStatus(db, {
		capture: { state: 'active', verdict: 'partial', reason, missing_hooks: ['mmap_write'] },
		enhanced_tracing: { requested: true, state: 'on', since_ms: 0 },
	});
	recordCaptureDrain(db, [pool], now - 600, now - 5, [{ from_ms: (now - 300) * 1000, to_ms: (now - 241) * 1000 }]);

	const all = await app.fetch(request({ sections: ['drives', 'activity', 'processes'] }));
	expect(all.status).toBe(200);
	expect(all.headers.get('Cache-Control')).toBe('no-store');
	const text = await all.text();
	for (const privateValue of [device, pool, dataset, name, model, serial, command, hash, invalidMetric, reason]) {
		expect(text).not.toContain(privateValue);
	}
	expect(JSON.parse(text)).toMatchObject({
		schema_version: 1,
		sections: {
			drives: { disks: [{ id: 'disk-1', pool: 'pool-1', model_present: true, catalog_spec: null }] },
			activity: {
				collection: {
					capture: 'active',
					capture_verdict: 'partial',
					missing_hook_count: 1,
					writer_tracing: 'on',
				},
				capture_coverage: [
					{
						pool: 'pool-1',
						activity: { covered: true, gap_seconds: 60 },
						reads: { covered: true, gap_seconds: 60 },
						writers: { covered: true, gap_seconds: 60 },
					},
				],
				wakes: [
					{
						pool: 'pool-1',
						disks: [{ id: 'disk-1', sampled: false, reads: null }],
						attributions: [
							{ source: 'disk_read', dataset: 'dataset-1', process: 'process-1', last_event_offset_seconds: -1 },
						],
					},
				],
				io_sessions: [{ pool: 'pool-1', dataset: 'dataset-1', process: 'process-1', duration_seconds: 180 }],
			},
			processes: { items: [{ id: 'process-1', recognition: 'unrecognized' }] },
		},
	});
	const selection: DiagnosticReportRequest = { sections: ['drives'] };
	const selected = await app.fetch(request(selection));
	const report = (await selected.json()) as { sections: object };
	expect(Object.keys(report.sections)).toEqual(['drives']);
	expect(JSON.parse(text).sections.activity.wakes).toHaveLength(1);
});

test('allows a metadata-only report and rejects arbitrary options', async () => {
	const app = apiRoutes(db, new EventStream());
	const minimal = await app.fetch(request({ sections: [] }));
	expect(await minimal.json()).toMatchObject({ sections: {} });
	for (const body of [
		{ reason: 'bug', sections: [] },
		{ sections: ['disks'] },
		{ sections: ['drives', 'drives'] },
		{ sections: [], path: '/fictional/path' },
		{},
	]) {
		const result = await app.fetch(request(body));
		expect(result.status).toBe(400);
		expect(await result.json()).toEqual({ error: 'invalid diagnostic report selection' });
	}
});

test('includes log evidence only on request and keeps arbitrary log text private', async () => {
	const original = process.env.LOG_DIR;
	const dir = mkdtempSync(join(tmpdir(), 'spinwatch-diagnostic-logs-'));
	const app = apiRoutes(db, new EventStream());
	const now = Date.now();
	const line = (age: number, level: string, msg: string, fields: Record<string, unknown> = {}) =>
		JSON.stringify({ time: new Date(now - age * 1000).toISOString(), level, msg, ...fields });
	const privateText = 'fictional-secret "name"';
	const pool = 'fictional-logs-pool';
	const device = '/dev/fictional-logs-device';
	registerDisk(db, { pool, device });
	writeFileSync(
		join(dir, 'core.log'),
		[
			line(60, 'ERROR', privateText, { stack: `stack ${privateText}`, found: 1_234_567 }),
			line(30, 'WARN', privateText, { token: 'fictional-secret-token' }),
			line(10, 'ERROR', 'poll tick failed', { pool, err: `probe /pools: status 503 — ${privateText}` }),
		].join('\n'),
	);
	writeFileSync(
		join(dir, 'probe.log.1'),
		line(20, 'WARN', 'sensor exited unexpectedly; restarting', {
			sensor: 'zevents',
			device,
			err: `permission denied for ${device}`,
			found: 'fictional-secret-metric',
		}) + '\n',
	);
	process.env.LOG_DIR = dir;
	try {
		const minimal = await app.fetch(request({ sections: ['drives'] }));
		expect(await minimal.json()).not.toHaveProperty('sections.logs');
		const response = await app.fetch(request({ sections: ['drives', 'logs'] }));
		expect(response.status).toBe(200);
		const text = await response.text();
		for (const privateValue of ['fictional-secret', '1234567', pool, device, dir])
			expect(text).not.toContain(privateValue);
		expect(JSON.parse(text)).toMatchObject({
			sections: {
				drives: { disks: [{ pool: 'pool-1' }] },
				logs: {
					window_hours: 24,
					file_logging_configured: true,
					core: {
						files_found: true,
						entries: [
							{
								event: 'poll tick failed',
								level: 'error',
								pool: 'pool-1',
								probe_endpoint: '/pools',
								http_status: 503,
								error_kind: 'http_error',
							},
							{ event: null, level: 'warn', message_ref: 'log-message-1' },
							{ event: null, level: 'error', message_ref: 'log-message-1' },
						],
					},
					probe: {
						files_found: true,
						entries: [
							{
								event: 'sensor exited unexpectedly; restarting',
								level: 'warn',
								device: 'disk-1',
								sensor: 'zevents',
								error_kind: 'permission_denied',
							},
						],
					},
				},
			},
		});
		appendFileSync(
			join(dir, 'core.log'),
			`\n${line(5, 'WARN', 'fictional-job --password=fictional-pw exited', { err: 'exit 1 from https://u:fictional-pw@x.invalid' })}`,
		);
		const named = await app.fetch(request({ sections: ['logs'], identifiers: 'included' }));
		const namedText = await named.text();
		expect(namedText).not.toContain('fictional-pw');
		const core = JSON.parse(namedText).sections.logs.core.entries;
		expect(core[0]).toMatchObject({
			event: null,
			message: 'fictional-job --password=[redacted]',
			error: 'exit 1 from https://u:[redacted]@x.invalid',
		});
		expect(core[1]).toMatchObject({ event: 'poll tick failed', error: `probe /pools: status 503 — ${privateText}` });
	} finally {
		if (original === undefined) delete process.env.LOG_DIR;
		else process.env.LOG_DIR = original;
		rmSync(dir, { recursive: true, force: true });
	}
});

test('includes real names only on request, and never secrets', async () => {
	const app = apiRoutes(db, new EventStream());
	const now = Math.floor(Date.now() / 1000);
	registerDisk(
		db,
		{
			device: '/dev/fictional-named',
			pool: 'fictional-named-pool',
			serial: 'fictional-named-serial',
			model: 'Fictional – Model',
		},
		now,
	);
	db.run(
		`INSERT INTO attribution_identities (id, identity_hash, raw_process, command_line, first_seen, last_seen)
		 VALUES (5, 'fictional-hash', 'fictional-sync', 'sshpass -p fictional-secret fictional-sync /mnt/x', ?, ?)`,
		[now, now],
	);
	const body = { sections: ['drives', 'processes'] };
	const labelledResponse = await app.fetch(request(body));
	expect(labelledResponse.status).toBe(200);
	const labelled = await labelledResponse.json();
	expect(labelled).toMatchObject({ identifiers: 'labelled' });
	expect(JSON.stringify(labelled)).not.toContain('Fictional');
	expect(labelled).not.toHaveProperty('legend');

	const response = await app.fetch(request({ ...body, identifiers: 'included' }));
	const text = await response.text();
	expect(text).not.toContain('fictional-secret');
	expect(JSON.parse(text)).toMatchObject({
		identifiers: 'included',
		legend: {
			'pool-1': 'fictional-named-pool',
			'disk-1': { device: '/dev/fictional-named', serial: 'fictional-named-serial', model: 'Fictional – Model' },
			'process-1': { raw_process: 'fictional-sync', command_line: 'sshpass -p [redacted] fictional-sync /mnt/x' },
		},
	});
	const invalid = await app.fetch(request({ ...body, identifiers: 'everything' }));
	expect(invalid.status).toBe(400);
});

test('accepts release and edge version strings and drops anything else', async () => {
	const app = apiRoutes(db, new EventStream());
	const original = process.env.SPINWATCH_VERSION;
	try {
		for (const [version, expected] of [
			['1.2.3', '1.2.3'],
			['1.2.3-rc.1', '1.2.3-rc.1'],
			['0.0.1+abc1234', '0.0.1+abc1234'],
			['1.2.3 private', null],
		] as const) {
			process.env.SPINWATCH_VERSION = version;
			const report = await (await app.fetch(request({ sections: [] }))).json();
			expect(report).toMatchObject({ spinwatch_version: expected });
		}
	} finally {
		if (original === undefined) delete process.env.SPINWATCH_VERSION;
		else process.env.SPINWATCH_VERSION = original;
	}
});
