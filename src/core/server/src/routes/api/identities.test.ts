import { describe, test, expect } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { openMemoryDb } from '../../db';
import { EventStream } from '../../stream';
import { apiRoutes } from './index';

const T = 1_700_000_000;

function app() {
	const db = openMemoryDb();
	return { db, api: apiRoutes(db, new EventStream()) };
}

const get = (a: ReturnType<typeof app>, path: string) => a.api.request(`http://x${path}`);

function identity(db: Database): number {
	db.prepare(
		`INSERT INTO attribution_identities (identity_hash, process, raw_process, command_line, first_seen, last_seen)
     VALUES ('h1', 'restic', 'restic', '/usr/bin/restic backup', ?, ?)`,
	).run(T, T);
	return Number((db.prepare('SELECT id FROM attribution_identities').get() as { id: number }).id);
}

function instance(db: Database, id: number, startedAt: number, o: Partial<{ open: number; reads: number }> = {}) {
	db.prepare(
		`INSERT INTO io_sessions
       (process_name, pool, dataset, started_at, ended_at, read_count, write_count, active_seconds, open, identity_id)
     VALUES ('restic', 'tank', 'tank/backups', ?, ?, ?, 1, 60, ?, ?)`,
	).run(startedAt, startedAt + 60, o.reads ?? 5, o.open ?? 0, id);
}

type Instance = { id: number; startedAt: number; endedAt: number | null; readCount: number; wokeDisk: boolean };

describe('GET /identities/:id/instances', () => {
	test('serves the detected instances newest first', async () => {
		const a = app();
		const id = identity(a.db);
		instance(a.db, id, T);
		instance(a.db, id, T + 3600, { reads: 9 });

		const body = (await (await get(a, `/identities/${id}/instances`)).json()) as Instance[];
		expect(body.map(i => i.startedAt)).toEqual([T + 3600, T]);
		expect(body[0]!.readCount).toBe(9);
		expect(body[0]!.endedAt).toBe(T + 3660);
		expect(body[0]!.wokeDisk).toBe(false);
	});

	test('an instance still running has no end rather than a stale one', async () => {
		// `ended_at` on an open row is the last sample, not an ending; reporting it
		// as one would draw a bar that stops while the process is still writing.
		const a = app();
		const id = identity(a.db);
		instance(a.db, id, T, { open: 1 });

		const body = (await (await get(a, `/identities/${id}/instances`)).json()) as Instance[];
		expect(body[0]!.endedAt).toBeNull();
	});

	test('limit is honoured and clamped', async () => {
		const a = app();
		const id = identity(a.db);
		for (let i = 0; i < 5; i++) instance(a.db, id, T + i * 600);

		expect((await (await get(a, `/identities/${id}/instances?limit=2`)).json()) as Instance[]).toHaveLength(2);
		// Nonsense asks fall back to the default rather than 400-ing a page load.
		expect((await (await get(a, `/identities/${id}/instances?limit=abc`)).json()) as Instance[]).toHaveLength(5);
	});

	test('an id with no instances is an empty list, not a 404', async () => {
		const a = app();
		const id = identity(a.db);
		expect(await (await get(a, `/identities/${id}/instances`)).json()).toEqual([]);
	});

	test('400s on a non-numeric id', async () => {
		const a = app();
		expect((await get(a, '/identities/abc/instances')).status).toBe(400);
	});
});
