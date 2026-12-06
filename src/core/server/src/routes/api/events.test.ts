import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { initAuth, authMiddleware } from '../../auth';
import { bootstrapAdminAccount } from '../../auth/bootstrap';
import { insertWake, openMemoryDb, registerDisk } from '../../db';
import { getAdminAccount } from '../../db/queries/adminAccount';
import { createApiKey, verifyApiKey } from '../../db/queries/apiKeys';
import { EventStream } from '../../stream';
import { apiRoutes } from '.';

const CREDS = { AUTH_USERNAME: 'admin', AUTH_PASSWORD: 'hunter22', AUTH_SECRET: 'test-secret' };

async function makeApp() {
	const db = openMemoryDb();
	await bootstrapAdminAccount(db, CREDS as NodeJS.ProcessEnv, { log: () => {}, warn: () => {} });
	const cfg = await initAuth(CREDS as NodeJS.ProcessEnv, { loadAccount: () => getAdminAccount(db) });
	cfg.verifyApiKey = token => verifyApiKey(db, token);
	const app = new Hono();
	app.use('/api/*', authMiddleware(cfg));
	app.route('/api', apiRoutes(db, new EventStream()));
	const { token } = createApiKey(db, 'reader', 'read');
	return { app, db, token };
}

type Row = { id: number; woken_at: number; pool: string };
type Page = { rows: Row[]; next: string | null; status: number };

async function page(app: Hono, token: string, query: string): Promise<Page> {
	const res = await app.fetch(
		new Request(`http://localhost/api/events?${query}`, { headers: { Authorization: `Bearer ${token}` } }),
	);
	const body = res.ok ? ((await res.json()) as Row[]) : [];
	return { rows: body, next: res.headers.get('X-Next-Cursor'), status: res.status };
}

async function readAll(app: Hono, token: string, query: string): Promise<{ rows: Row[]; pages: number }> {
	const rows: Row[] = [];
	let before: string | null = null;
	let pages = 0;
	const cursors = new Set<string>();
	do {
		const p = await page(app, token, `${query}${before ? `&before=${before}` : ''}`);
		expect(p.status).toBe(200);
		rows.push(...p.rows);
		before = p.next;
		if (before) {
			expect(cursors.has(before)).toBe(false);
			cursors.add(before);
		}
		pages++;
	} while (before);
	return { rows, pages };
}

describe('GET /api/events paging', () => {
	test('a read-only token reads more than 500 wakes in full through cursors', async () => {
		const { app, db, token } = await makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		for (let i = 0; i < 1203; i++) {
			insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: 1_000 + ((i * 97) % 137), attributions: [] });
		}

		const { rows, pages } = await readAll(app, token, 'from=1000&to=1136&limit=500');
		const expected = db
			.query<{ id: number }, []>('SELECT id FROM wake_events ORDER BY woken_at DESC, id DESC')
			.all()
			.map(row => row.id);

		expect(pages).toBe(3);
		expect(rows).toHaveLength(1203);
		expect(new Set(rows.map(r => r.id)).size).toBe(1203);
		expect(rows.map(r => r.id)).toEqual(expected);
	});

	test('the last page carries no cursor, and an exact fit does not invent a further one', async () => {
		const { app, db, token } = await makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		for (let i = 0; i < 4; i++) insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: 100 + i });

		expect((await page(app, token, 'limit=4')).next).toBeNull();
		expect((await page(app, token, 'limit=3')).next).not.toBeNull();
	});

	test('wakes in the same second are neither skipped nor repeated across a page boundary', async () => {
		const { app, db, token } = await makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const ids = Array.from(
			{ length: 7 },
			() => insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: 500 }).wakeEventId,
		);

		const { rows } = await readAll(app, token, 'limit=2');

		expect(rows.map(r => r.id)).toEqual([...ids].reverse());
	});

	test('a cursor keeps the from/to window', async () => {
		const { app, db, token } = await makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		for (let i = 0; i < 10; i++) insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: 100 + i });

		const { rows } = await readAll(app, token, 'from=103&to=107&limit=2');

		expect(rows.map(r => r.woken_at)).toEqual([107, 106, 105, 104, 103]);
	});

	test('filters by pool, and pages within the filter', async () => {
		const { app, db, token } = await makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		registerDisk(db, { device: '/dev/sdb', pool: 'pool2' });
		for (let i = 0; i < 6; i++) {
			insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: 100 + i * 2 });
			insertWake(db, { device: '/dev/sdb', pool: 'pool2', woken_at: 101 + i * 2 });
		}

		const first = await page(app, token, 'pool=pool2&limit=4');
		expect(first.rows.map(r => r.pool)).toEqual(['pool2', 'pool2', 'pool2', 'pool2']);
		expect(first.next).not.toBeNull();

		const all = await readAll(app, token, 'pool=pool2&limit=4');
		expect(all.rows).toHaveLength(6);
		expect(new Set(all.rows.map(r => r.pool))).toEqual(new Set(['pool2']));
		expect((await page(app, token, 'pool=nonesuch')).rows).toEqual([]);
		expect((await page(app, token, 'limit=500')).rows).toHaveLength(12);
	});

	test('disk membership, encoded pool and cursor all constrain the result', async () => {
		const { app, db, token } = await makeApp();
		const pool = 'mypool +%&';
		const disk = registerDisk(db, { device: '/dev/sda', pool });
		registerDisk(db, { device: '/dev/sdb', pool });
		const first = insertWake(db, { device: '/dev/sda', pool, woken_at: 105 }).wakeEventId;
		insertWake(db, { device: '/dev/sda', pool: 'pool2', woken_at: 104 });
		insertWake(db, { device: '/dev/sdb', pool, woken_at: 103 });
		const second = insertWake(db, {
			disks: [{ device: '/dev/sdb' }, { device: '/dev/sda' }],
			pool,
			woken_at: 102,
		}).wakeEventId;
		const query = new URLSearchParams({ disk_id: String(disk), pool, limit: '1' });
		const { rows, pages } = await readAll(app, token, query.toString());
		expect(pages).toBe(2);
		expect(rows.map(r => r.id)).toEqual([first, second]);
	});

	test('an older to bound still applies to a cursor from a broader range', async () => {
		const { app, db, token } = await makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		for (const woken_at of [90, 110, 100, 120]) insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at });
		const first = await page(app, token, 'limit=1');
		expect(first.next).toBeTruthy();
		const bounded = await page(app, token, `before=${first.next}&to=100`);
		expect(bounded.rows.map(r => r.woken_at)).toEqual([100, 90]);
		expect(bounded.next).toBeNull();
	});

	test('limit clamps to one and 500 at both boundaries', async () => {
		const { app, db, token } = await makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		for (let i = 0; i < 501; i++) insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: 100 + i });
		for (const [limit, length] of [
			[0, 1],
			[1, 1],
			[500, 500],
			[501, 500],
		] as const) {
			const result = await page(app, token, `limit=${limit}`);
			expect(result.rows).toHaveLength(length);
			const last = result.rows[length - 1]!;
			expect(result.next).toBe(`${last.woken_at}:${last.id}`);
		}
	});

	test('a malformed cursor is a 400, not a silent first page', async () => {
		const { app, token } = await makeApp();
		for (const before of ['abc', '12', '12:', '1:2:3', '-5:1', '1e3:4', '4:-1', '1:1.5', '0.1:4']) {
			expect((await page(app, token, `before=${encodeURIComponent(before)}`)).status).toBe(400);
		}
	});

	test.each(['', '9'.repeat(310) + ':1', '5:9007199254740993'])(
		'rejects an empty or unrepresentable cursor (case %#)',
		async before => {
			const { app, token } = await makeApp();
			expect((await page(app, token, `before=${encodeURIComponent(before)}`)).status).toBe(400);
		},
	);

	test('without a cursor or pool the body is the bare array it always was', async () => {
		const { app, db, token } = await makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: 100 });

		const res = await app.fetch(
			new Request('http://localhost/api/events', { headers: { Authorization: `Bearer ${token}` } }),
		);

		expect(Array.isArray(await res.json())).toBe(true);
		expect(res.headers.get('X-Next-Cursor')).toBeNull();
	});
});

describe('wake event paging indexes (#630)', () => {
	test.each([
		['', 'idx_wake_events_woken_id'],
		['we.pool = ? AND ', 'idx_wake_events_pool_woken_id'],
	])('a keyset page %# is served in order from an index, with no sort of the page', (filter, index) => {
		const db = openMemoryDb();
		const plan = db
			.prepare(
				`EXPLAIN QUERY PLAN SELECT we.id FROM wake_events we WHERE ${filter}(we.woken_at, we.id) < (?, ?)
				 ORDER BY we.woken_at DESC, we.id DESC LIMIT 101`,
			)
			.all(...(filter ? ['tank', 5, 5] : [5, 5])) as { detail: string }[];
		const text = plan.map(r => r.detail).join('\n');
		expect(text).toContain(index);
		expect(text).not.toContain('TEMP B-TREE');
	});
});
