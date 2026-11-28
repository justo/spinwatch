import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { DiagnosticReportRequest } from '@spinwatch/shared';
import { openMemoryDb, registerDisk, insertWake } from '../../db';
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
	const path = '/mnt/fictional-private-watch-path';
	const invalidMetric = 'fictional-string-in-numeric-column';
	const diskId = registerDisk(db, { device, pool, model, serial }, now - 60);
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
				source: 'file',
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
		`INSERT INTO io_sessions (process_name, pool, dataset, identity_id, started_at, ended_at)
		 VALUES (?, ?, ?, 73, ?, ?)`,
		[name, pool, dataset, now - 300, now - 120],
	);
	db.run("INSERT INTO config (key, value) VALUES ('daemon_fatrace_paths', ?)", [JSON.stringify([path])]);

	const all = await app.fetch(request({ reason: 'bug', sections: ['drives', 'activity', 'processes'] }));
	expect(all.status).toBe(200);
	expect(all.headers.get('Cache-Control')).toBe('no-store');
	const text = await all.text();
	for (const privateValue of [device, pool, dataset, name, model, serial, command, hash, path, invalidMetric]) {
		expect(text).not.toContain(privateValue);
	}
	expect(JSON.parse(text)).toMatchObject({
		schema_version: 1,
		reason: 'bug',
		sections: {
			drives: { disks: [{ id: 'disk-1', pool: 'pool-1', catalog_spec: null }] },
			activity: {
				collection: { watch_path_count: 1 },
				wakes: [
					{
						pool: 'pool-1',
						disks: [{ id: 'disk-1', sampled: false, reads: null }],
						attributions: [
							{ source: 'file', dataset: 'dataset-1', process: 'process-1', last_event_offset_seconds: -1 },
						],
					},
				],
				io_sessions: [{ pool: 'pool-1', dataset: 'dataset-1', process: 'process-1', duration_seconds: 180 }],
			},
			processes: { items: [{ id: 'process-1', recognition: 'unrecognized' }] },
		},
	});
	const selection: DiagnosticReportRequest = { reason: 'drive-recognition', sections: ['drives'] };
	const selected = await app.fetch(request(selection));
	const report = (await selected.json()) as { sections: object };
	expect(Object.keys(report.sections)).toEqual(['drives']);
	expect(JSON.parse(text).sections.activity.wakes).toHaveLength(1);
});

test('allows a metadata-only report and rejects arbitrary options', async () => {
	const app = apiRoutes(db, new EventStream());
	const minimal = await app.fetch(request({ reason: 'process-recognition', sections: [] }));
	expect(await minimal.json()).toMatchObject({ reason: 'process-recognition', sections: {} });
	for (const body of [
		{ reason: 'custom', sections: [] },
		{ reason: 'bug', sections: ['disks'] },
		{ reason: 'bug', sections: ['drives', 'drives'] },
		{ reason: 'bug', sections: [], path: '/fictional/path' },
		{ reason: 'bug' },
	]) {
		const result = await app.fetch(request(body));
		expect(result.status).toBe(400);
		expect(await result.json()).toEqual({ error: 'invalid diagnostic report selection' });
	}
});
