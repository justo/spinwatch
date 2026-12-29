import { describe, test, expect } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { insertState, openMemoryDb, registerDisk } from '../../db';
import { addSession } from '../../ioRollup/rollup';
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

function event(db: Database, id: number, startedAt: number, o: Partial<{ open: number; reads: number }> = {}) {
	db.prepare(
		`INSERT INTO io_sessions
       (process_name, pool, dataset, started_at, ended_at, read_count, write_count, active_seconds, open, identity_id,
        capture_kind)
     VALUES ('restic', 'tank', 'tank/backups', ?, ?, ?, 1, 60, ?, ?, 'ebpf_activity')`,
	).run(startedAt, startedAt + 60, o.reads ?? 5, o.open ?? 0, id);
	addSession(db, {
		pool: 'tank',
		process_name: 'restic',
		identity_id: id,
		started_at: startedAt,
		ended_at: startedAt + 60,
		read_count: o.reads ?? 5,
		write_count: 1,
		active_seconds: 60,
	});
}

type EventRow = {
	id: number;
	startedAt: number;
	endedAt: number | null;
	lastActivityAt?: number;
	readCount: number;
	wokeDisk: boolean;
};

test('identity detail only explains the requested session of this identity', async () => {
	const a = app();
	const id = identity(a.db);
	event(a.db, id, T);
	registerDisk(a.db, { device: '/dev/sda', serial: 'disk-a', pool: 'tank' }, T - 120);
	insertState(a.db, '/dev/sda', 'ACTIVE', 'spinning', T - 60, (T - 60) * 1000);
	a.db.run('UPDATE disks SET last_seen_at=?', [T + 120]);
	a.db.run('INSERT INTO power_poll_spans(started_at,last_at) VALUES (?,?)', [T - 120, T + 120]);
	const path = `/identities/${id}`;
	expect(await (await get(a, path + '?session=1')).json()).toMatchObject({
		session_power: { id: 1, state: 'already_awake' },
	});
	for (const query of ['', '?session=abc', '?session=2']) {
		expect(await (await get(a, path + query)).json()).not.toHaveProperty('session_power');
	}
});

describe('GET /identities/:id/events', () => {
	test('serves the detected events newest first', async () => {
		const a = app();
		const id = identity(a.db);
		event(a.db, id, T);
		event(a.db, id, T + 3600, { reads: 9 });

		const body = (await (await get(a, `/identities/${id}/events`)).json()) as EventRow[];
		expect(body.map(i => i.startedAt)).toEqual([T + 3600, T]);
		expect(body[0]!.readCount).toBe(9);
		expect(body[0]!.endedAt).toBe(T + 3660);
		expect(body[0]!.wokeDisk).toBe(false);
	});

	test('an open event includes its latest observation and keeps a null end', async () => {
		// `ended_at` on an open row is the last sample, not an ending.
		const a = app();
		const id = identity(a.db);
		event(a.db, id, T, { open: 1 });

		const body = (await (await get(a, `/identities/${id}/events`)).json()) as EventRow[];
		expect(body[0]!.endedAt).toBeNull();
		expect(body[0]!.lastActivityAt).toBe(T + 60);
	});

	test('limit is honoured and clamped', async () => {
		const a = app();
		const id = identity(a.db);
		for (let i = 0; i < 5; i++) event(a.db, id, T + i * 600);

		expect((await (await get(a, `/identities/${id}/events?limit=2`)).json()) as EventRow[]).toHaveLength(2);
		// Nonsense asks fall back to the default rather than 400-ing a page load.
		expect((await (await get(a, `/identities/${id}/events?limit=abc`)).json()) as EventRow[]).toHaveLength(5);
	});

	test('an id with no events is an empty list, not a 404', async () => {
		const a = app();
		const id = identity(a.db);
		expect(await (await get(a, `/identities/${id}/events`)).json()).toEqual([]);
	});

	test('400s on a non-numeric id', async () => {
		const a = app();
		expect((await get(a, '/identities/abc/events')).status).toBe(400);
	});
});

describe('GET /identities', () => {
	test('lists identities with the matched program named, and null when none matched', async () => {
		const a = app();
		const id = identity(a.db);
		event(a.db, id, T);
		const res = await get(a, '/identities');
		expect(res.status).toBe(200);
		const rows = (await res.json()) as { id: number; sessions: number; program: unknown; known_cause?: unknown }[];
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ id, sessions: 1, program: null });
		expect(rows[0]).not.toHaveProperty('known_cause');
		expect(rows[0]).not.toHaveProperty('command_line');
		expect(rows[0]).not.toHaveProperty('user_id');
		expect(rows[0]).not.toHaveProperty('cgroup_path');
	});
});

describe('GET /process-groups (#573)', () => {
	test('serves a group by its name, with members and merged events', async () => {
		const a = app();
		const id = identity(a.db);
		event(a.db, id, T);

		const list = (await (await get(a, '/process-groups')).json()) as { name: string; members: number }[];
		expect(list).toEqual([expect.objectContaining({ name: 'restic', members: 1 })]);

		const detail = (await (await get(a, '/process-groups/restic')).json()) as { members: { id: number }[] };
		expect(detail.members.map(m => m.id)).toEqual([id]);

		const events = (await (await get(a, '/process-groups/restic/events')).json()) as { identityId: number }[];
		expect(events.map(e => e.identityId)).toEqual([id]);

		expect((await get(a, '/process-groups/nope')).status).toBe(404);
	});

	test('a name with reserved characters round-trips', async () => {
		const a = app();
		a.db
			.prepare(
				`INSERT INTO attribution_identities (identity_hash, process, raw_process, command_line, first_seen, last_seen)
         VALUES ('h2', 'Plex Media Server', 'Plex Media Serv', '', ?, ?)`,
			)
			.run(T, T);
		const res = await get(a, `/process-groups/${encodeURIComponent('Plex Media Server')}`);
		expect(res.status).toBe(200);
	});
});

describe('datasets', () => {
	test('an identity names the datasets it touched; group members do not', async () => {
		const a = app();
		const id = identity(a.db);
		event(a.db, id, T);

		const detail = (await (await get(a, `/identities/${id}`)).json()) as Record<string, unknown>;
		expect(detail.datasets).toEqual(['tank/backups']);
		expect(detail).not.toHaveProperty('captured_by');
		const group = (await (await get(a, '/process-groups/restic')).json()) as { members: Record<string, unknown>[] };
		expect(group.members[0]).not.toHaveProperty('captured_by');
	});
});

describe('GET /process-groups', () => {
	test('narrows to a window, and refuses one it cannot read', async () => {
		const a = app();
		identity(a.db);
		const names = async (query: string) =>
			((await (await get(a, `/process-groups${query}`)).json()) as { name: string }[]).map(g => g.name);
		a.db.run(
			`INSERT INTO io_rollup_hourly (pool, hour_start, proc_key, identity_id, process_name, read_count, sessions, last_at)
       VALUES ('tank', ?, 'i:1', 1, 'restic', 5, 1, ?)`,
			[T - (T % 3600), T],
		);
		expect(await names('')).toEqual(['restic']);
		expect(await names(`?from=${T - 7200}&to=${T + 7200}`)).toEqual(['restic']);
		expect(await names(`?from=${T + 7200}`)).toEqual([]);
		for (const query of ['?from=abc', `?from=${T}&to=${T}`, '?to=-1']) {
			expect((await get(a, `/process-groups${query}`)).status).toBe(400);
		}
	});
});
