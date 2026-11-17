import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Hono } from 'hono';
import { Database } from 'bun:sqlite';
import { openMemoryDb } from '../../db';
import { initAuth, authMiddleware, type AuthConfig } from '../../auth';
import { bootstrapAdminAccount } from '../../auth/bootstrap';
import { getAdminAccount } from '../../db/queries/adminAccount';
import { createApiKey, deleteApiKey, verifyApiKey } from '../../db/queries/apiKeys';
import { authRoutes } from '../auth';
import { apiRoutes } from '.';
import { readCapped } from './maintenance';
import { EventStream } from '../../stream';
import { registerDisk } from '../../db';
import { setStoredLogLevel } from '../../db/queries/logLevels';
import { log } from '../../log';
import { afterDatabaseReplaced } from '../../logLevels';
import { dataEpoch } from '../../timeline/epoch';

const CREDS = { AUTH_USERNAME: 'admin', AUTH_PASSWORD: 'hunter22', AUTH_SECRET: 'test-secret' };

// Mirrors index.ts: public auth routes, the guard, then the API with the auth
// config threaded through so the maintenance routes can see it. `replaced`
// stands in for the poll loop's renewSession hook.
async function makeApp(env: Record<string, string> = CREDS) {
	const db = openMemoryDb();
	await bootstrapAdminAccount(db, env as NodeJS.ProcessEnv, { log: () => {}, warn: () => {} });
	const cfg: AuthConfig = await initAuth(env as NodeJS.ProcessEnv, { loadAccount: () => getAdminAccount(db) });
	cfg.verifyApiKey = token => verifyApiKey(db, token);
	const replaced: { count: number } = { count: 0 };
	const app = new Hono();
	app.route('/api/auth', authRoutes(cfg));
	app.use('/api/*', authMiddleware(cfg));
	app.route(
		'/api',
		apiRoutes(db, new EventStream(), null, cfg, () => {
			replaced.count++;
		}),
	);
	return { app, db, cfg, replaced };
}

function req(path: string, init?: RequestInit) {
	return new Request(`http://localhost${path}`, init);
}

// Response.json() is `unknown` on the routes Hono cannot infer a body type for,
// so every assertion goes through one narrowing helper rather than casting at
// each call site.
async function body(res: Response): Promise<{ ok?: boolean; error?: string }> {
	return (await res.json()) as { ok?: boolean; error?: string };
}

async function sessionCookie(app: Hono): Promise<string> {
	const res = await app.fetch(
		req('/api/auth/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username: 'admin', password: 'hunter22' }),
		}),
	);
	return res.headers.get('set-cookie')!.split(';')[0]!;
}

// Authenticated call carrying the confirmation header maintenance requires.
function call(app: Hono, cookie: string, op: 'export' | 'import' | 'reset', init: RequestInit = {}) {
	if (op === 'export' && init.body === undefined) init = { ...init, body: JSON.stringify({ password: 'hunter22' }) };
	return app.fetch(
		req(`/api/maintenance/${op}`, {
			method: 'POST',
			...init,
			headers: { cookie, 'X-SpinWatch-Confirm': op, ...(init.headers ?? {}) },
		}),
	);
}

describe('database maintenance — access control', () => {
	test('every operation rejects an unauthenticated caller', async () => {
		const { app } = await makeApp();
		for (const op of ['export', 'import', 'reset'] as const) {
			const res = await app.fetch(
				req(`/api/maintenance/${op}`, { method: 'POST', headers: { 'X-SpinWatch-Confirm': op } }),
			);
			expect(res.status).toBe(401);
		}
	});

	test('an unclaimed instance refuses every operation', async () => {
		// Running without AUTH_* is a deliberate, supported choice. Refusing to
		// An unclaimed instance has no operator to authorise anything, and an
		// export of it would still hand out whatever the volume already holds.
		const { app } = await makeApp({});
		for (const op of ['export', 'reset'] as const) {
			const res = await app.fetch(
				req(`/api/maintenance/${op}`, { method: 'POST', headers: { 'X-SpinWatch-Confirm': op } }),
			);
			expect(res.status).toBe(401);
		}
	});

	test('the confirmation header is required even from an authenticated caller', async () => {
		// Auth and CSRF are separate controls: a custom header cannot ride a
		// cross-origin request, and that is what stops a hostile page driving
		// these endpoints with the operator's own cookie.
		const { app } = await makeApp();
		const cookie = await sessionCookie(app);
		const res = await app.fetch(req('/api/maintenance/reset', { method: 'POST', headers: { cookie } }));
		expect(res.status).toBe(428);
	});

	test('the confirmation header is required, and must name the operation', async () => {
		const { app } = await makeApp();
		const cookie = await sessionCookie(app);

		const missing = await app.fetch(req('/api/maintenance/reset', { method: 'POST', headers: { cookie } }));
		expect(missing.status).toBe(428);

		// A header for a different operation must not authorise this one.
		const mismatched = await app.fetch(
			req('/api/maintenance/reset', { method: 'POST', headers: { cookie, 'X-SpinWatch-Confirm': 'export' } }),
		);
		expect(mismatched.status).toBe(428);
	});

	test('GET is not routed — the session cookie rides top-level navigations', async () => {
		const { app } = await makeApp();
		const cookie = await sessionCookie(app);
		const res = await app.fetch(req('/api/maintenance/export', { method: 'GET', headers: { cookie } }));
		expect(res.status).toBe(404);
	});
});

describe('database maintenance — export', () => {
	test('returns a SQLite snapshot as a no-store attachment', async () => {
		const { app, db } = await makeApp();
		const cookie = await sessionCookie(app);
		registerDisk(db, { serial: 'SERIAL123', model: 'Demo Drive', device: '/dev/sdb', pool: 'mypool' });

		const res = await call(app, cookie, 'export');
		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toBe('application/vnd.sqlite3');
		expect(res.headers.get('content-disposition')).toContain('attachment; filename="spinwatch-backup-');
		expect(res.headers.get('cache-control')).toBe('no-store');

		const bytes = new Uint8Array(await res.arrayBuffer());
		expect(Buffer.from(bytes.subarray(0, 15)).toString()).toBe('SQLite format 3');
	});
});

describe('database maintenance — import', () => {
	// Produces a real exported snapshot to feed back in, which is exactly the
	// round trip an operator performs.
	async function snapshotOf(app: Hono, cookie: string): Promise<Uint8Array> {
		const res = await call(app, cookie, 'export');
		return new Uint8Array(await res.arrayBuffer());
	}

	function upload(bytes: Uint8Array, name = 'backup.db'): FormData {
		const form = new FormData();
		form.set('file', new File([bytes], name, { type: 'application/vnd.sqlite3' }));
		return form;
	}

	test('round-trips an exported snapshot back over a changed database', async () => {
		const { app, db } = await makeApp();
		const cookie = await sessionCookie(app);

		registerDisk(db, { serial: 'SERIAL123', model: 'Demo Drive', device: '/dev/sdb', pool: 'mypool' });
		const snapshot = await snapshotOf(app, cookie);

		// Diverge from the snapshot, then restore it.
		registerDisk(db, { serial: 'SERIAL456', model: 'Second Drive', device: '/dev/sdc', pool: 'pool2' });
		expect((db.prepare('SELECT COUNT(*) AS n FROM disks').get() as { n: number }).n).toBe(2);

		const res = await call(app, cookie, 'import', { body: upload(snapshot) });
		expect(res.status).toBe(200);
		expect((await body(res)).ok).toBe(true);

		const serials = (db.prepare('SELECT serial FROM disks').all() as { serial: string }[]).map(r => r.serial);
		expect(serials).toEqual(['SERIAL123']);
	});

	test('an import ignores planted and revoked tokens while existing integrations keep working', async () => {
		const { app, db } = await makeApp();
		const cookie = await sessionCookie(app);
		const revoked = createApiKey(db, 'revoked', 'write');
		const payload = Database.deserialize(db.serialize());
		const planted = createApiKey(payload, 'planted', 'write').token;
		const bytes = new Uint8Array(payload.serialize());
		payload.close();
		deleteApiKey(db, revoked.key.id);
		const live = createApiKey(db, 'live', 'read').token;

		const res = await call(app, cookie, 'import', { body: upload(bytes) });
		expect(res.status).toBe(200);
		for (const [token, status] of [
			[planted, 401],
			[revoked.token, 401],
			[live, 200],
		] as const) {
			const response = await app.fetch(req('/api/config', { headers: { Authorization: `Bearer ${token}` } }));
			expect(response.status).toBe(status);
		}
		expect((await app.fetch(req('/api/config', { headers: { cookie } }))).status).toBe(200);
	});

	test.each([
		[
			'view',
			'DROP TABLE change_markers; CREATE VIEW change_markers AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x AS id FROM c',
		],
		['trigger', 'CREATE TRIGGER t AFTER INSERT ON change_markers BEGIN SELECT 1; END'],
		['virtual table', 'CREATE VIRTUAL TABLE v USING fts5(x)'],
	])('rejects a payload with a %s before changing live data', async (_kind, sql) => {
		const { app, db, replaced } = await makeApp();
		const cookie = await sessionCookie(app);
		registerDisk(db, { serial: 'SERIAL123', model: 'Demo Drive', device: '/dev/sdb', pool: 'mypool' });
		const payload = openMemoryDb();
		payload.exec(sql);
		const bytes = new Uint8Array(payload.serialize());
		payload.close();
		const before = dataEpoch();

		const res = await call(app, cookie, 'import', { body: upload(bytes) });
		expect(res.status).toBe(400);
		expect((await body(res)).error).toContain('unexpected');
		expect((db.query('SELECT serial FROM disks').all() as { serial: string }[]).map(r => r.serial)).toEqual([
			'SERIAL123',
		]);
		expect(replaced.count).toBe(0);
		expect(dataEpoch()).toBe(before);
	});

	test('preserves the session-signing secret, so a crafted backup cannot plant one', async () => {
		const { app, db } = await makeApp();
		const cookie = await sessionCookie(app);

		db.prepare('INSERT OR REPLACE INTO auth_state (key, value) VALUES (?, ?)').run('session_secret', 'live-secret');
		const snapshot = await snapshotOf(app, cookie);
		db.prepare('UPDATE auth_state SET value = ? WHERE key = ?').run('rotated-since-snapshot', 'session_secret');

		const res = await call(app, cookie, 'import', { body: upload(snapshot) });
		expect(res.status).toBe(200);

		// The value in the payload must NOT win — otherwise a backup's author
		// knows the secret that signs this server's session cookies.
		const row = db.prepare('SELECT value FROM auth_state WHERE key = ?').get('session_secret') as { value: string };
		expect(row.value).toBe('rotated-since-snapshot');
	});

	test('rejects a file that is not a SQLite database', async () => {
		const { app } = await makeApp();
		const cookie = await sessionCookie(app);
		const res = await call(app, cookie, 'import', { body: upload(new TextEncoder().encode('not a database')) });
		expect(res.status).toBe(400);
		expect((await body(res)).error).toContain('not a SQLite database');
	});

	test('rejects a SQLite file that is not a SpinWatch database', async () => {
		const { app } = await makeApp();
		const cookie = await sessionCookie(app);

		// A real, valid SQLite file with an unrelated schema.
		const { Database } = await import('bun:sqlite');
		const path = `/tmp/spinwatch-foreign-${crypto.randomUUID()}.db`;
		const foreign = new Database(path, { create: true });
		foreign.exec('CREATE TABLE unrelated (a TEXT)');
		foreign.close();
		const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());

		const res = await call(app, cookie, 'import', { body: upload(bytes) });
		expect(res.status).toBe(400);
		expect((await body(res)).error).toContain('not a SpinWatch database');
	});

	test('rejects an empty upload and a missing file field', async () => {
		const { app } = await makeApp();
		const cookie = await sessionCookie(app);

		const empty = await call(app, cookie, 'import', { body: upload(new Uint8Array()) });
		expect(empty.status).toBe(400);

		const res = await call(app, cookie, 'import', { body: new FormData() });
		expect(res.status).toBe(400);
		expect((await body(res)).error).toContain('no file uploaded');
	});

	test('leaves the database intact when the payload is rejected', async () => {
		const { app, db } = await makeApp();
		const cookie = await sessionCookie(app);
		registerDisk(db, { serial: 'SERIAL123', model: 'Demo Drive', device: '/dev/sdb', pool: 'mypool' });

		await call(app, cookie, 'import', { body: upload(new TextEncoder().encode('garbage')) });

		expect((db.prepare('SELECT COUNT(*) AS n FROM disks').get() as { n: number }).n).toBe(1);
	});
});

describe('database maintenance — the poll loop is told the database changed', () => {
	// The loop caches a daemon_sessions id from boot. A reset deletes that row
	// (its heartbeat then updates nothing, leaving a permanent coverage gap) and
	// an import replaces it with unrelated history (the heartbeat then drags an
	// old session's coverage into the present). Both need the loop notified.
	function upload(bytes: Uint8Array): FormData {
		const form = new FormData();
		form.set('file', new File([bytes], 'backup.db', { type: 'application/vnd.sqlite3' }));
		return form;
	}

	test('reset notifies', async () => {
		const { app, replaced } = await makeApp();
		const cookie = await sessionCookie(app);
		const before = dataEpoch();
		await call(app, cookie, 'reset');
		expect(replaced.count).toBe(1);
		expect(dataEpoch()).not.toBe(before);
	});

	test('import notifies', async () => {
		const { app, replaced } = await makeApp();
		const cookie = await sessionCookie(app);
		const snapshot = new Uint8Array(await (await call(app, cookie, 'export')).arrayBuffer());

		const before = dataEpoch();
		await call(app, cookie, 'import', { body: upload(snapshot) });
		expect(replaced.count).toBe(1);
		expect(dataEpoch()).not.toBe(before);
	});

	test('export does not notify — it changes nothing', async () => {
		const { app, replaced } = await makeApp();
		const cookie = await sessionCookie(app);
		const before = dataEpoch();
		await call(app, cookie, 'export');
		expect(replaced.count).toBe(0);
		expect(dataEpoch()).toBe(before);
	});

	test('a rejected import does not notify', async () => {
		const { app, replaced } = await makeApp();
		const cookie = await sessionCookie(app);
		const before = dataEpoch();
		await call(app, cookie, 'import', { body: upload(new TextEncoder().encode('not a database')) });
		expect(replaced.count).toBe(0);
		expect(dataEpoch()).toBe(before);
	});
});

describe('database maintenance — the core log level follows the database (#400)', () => {
	function upload(bytes: Uint8Array): FormData {
		const form = new FormData();
		form.set('file', new File([bytes], 'backup.db', { type: 'application/vnd.sqlite3' }));
		return form;
	}

	// The shared logger, as index.ts wires it: the audit line and the level
	// change go through the same one, which is where the ordering matters.
	async function wiredApp() {
		const db = openMemoryDb();
		await bootstrapAdminAccount(db, CREDS as unknown as NodeJS.ProcessEnv, { log: () => {}, warn: () => {} });
		const cfg = await initAuth(CREDS as unknown as NodeJS.ProcessEnv, { loadAccount: () => getAdminAccount(db) });
		const app = new Hono();
		app.route('/api/auth', authRoutes(cfg));
		app.use('/api/*', authMiddleware(cfg));
		app.route(
			'/api',
			apiRoutes(
				db,
				new EventStream(),
				null,
				cfg,
				afterDatabaseReplaced(db, () => {}),
			),
		);
		return { app, db };
	}

	const lines: Record<string, unknown>[] = [];
	const original = { level: log.getLevel(), boot: log.bootLevel };
	beforeEach(() => {
		lines.length = 0;
		log.setSinks([{ write: line => void lines.push(JSON.parse(line) as Record<string, unknown>) }]);
		log.setLevel('info');
		log.bootLevel = 'info';
	});
	afterEach(() => {
		log.setSinks([]);
		log.setLevel(original.level);
		log.bootLevel = original.boot;
	});

	test("an import applies the backup's core level, and its audit line is written before that hides it", async () => {
		const { app, db } = await wiredApp();
		const cookie = await sessionCookie(app);
		setStoredLogLevel(db, 'core', 'error');
		const snapshot = new Uint8Array(await (await call(app, cookie, 'export')).arrayBuffer());
		db.prepare('DELETE FROM log_levels').run();

		expect((await call(app, cookie, 'import', { body: upload(snapshot) })).status).toBe(200);

		expect(log.getLevel()).toBe('error');
		expect(lines).toContainEqual(expect.objectContaining({ msg: 'database maintenance', operation: 'import' }));
		expect(lines).toContainEqual(expect.objectContaining({ msg: 'core log level changed', to: 'error' }));
	});

	test('a reset drops the stored level, returns to LOG_LEVEL, and is audited', async () => {
		const { app, db } = await wiredApp();
		const cookie = await sessionCookie(app);
		setStoredLogLevel(db, 'core', 'error');
		log.setLevel('error');

		expect((await call(app, cookie, 'reset')).status).toBe(200);

		expect(log.getLevel()).toBe('info');
		expect(lines).toContainEqual(expect.objectContaining({ msg: 'database maintenance', operation: 'reset' }));
	});
});

describe('database maintenance — reset', () => {
	test('clears user data and restores config defaults', async () => {
		const { app, db } = await makeApp();
		const cookie = await sessionCookie(app);

		registerDisk(db, { serial: 'SERIAL123', model: 'Demo Drive', device: '/dev/sdb', pool: 'mypool' });
		db.prepare('UPDATE config SET value = ? WHERE key = ?').run('999', 'poll_interval_seconds');

		const res = await call(app, cookie, 'reset');
		expect(res.status).toBe(200);
		expect((await body(res)).ok).toBe(true);

		expect((db.prepare('SELECT COUNT(*) AS n FROM disks').get() as { n: number }).n).toBe(0);
		expect((db.prepare('SELECT COUNT(*) AS n FROM pool_memberships').get() as { n: number }).n).toBe(0);

		// Schema is rebuilt, not merely emptied: the seeded defaults are back.
		const poll = db.prepare('SELECT value FROM config WHERE key = ?').get('poll_interval_seconds') as {
			value: string;
		};
		expect(poll.value).toBe('30');
	});

	test('keeps the signing secret but returns the instance to first-run setup (#243)', async () => {
		const { app, db } = await makeApp();
		const cookie = await sessionCookie(app);
		db.prepare('INSERT OR REPLACE INTO auth_state (key, value) VALUES (?, ?)').run('session_secret', 'keep-me');

		await call(app, cookie, 'reset');

		const row = db.prepare('SELECT value FROM auth_state WHERE key = ?').get('session_secret') as { value: string };
		expect(row.value).toBe('keep-me');

		// The admin account went with the data, so the cookie names nobody.
		expect((await app.fetch(req('/api/config', { headers: { cookie } }))).status).toBe(401);
		const status = await (await app.fetch(req('/api/auth/status'))).json();
		expect(status).toMatchObject({ setup_required: true });
	});

	test('a reset database still accepts writes (schema really is rebuilt)', async () => {
		const { app, db } = await makeApp();
		const cookie = await sessionCookie(app);
		expect((await call(app, cookie, 'reset')).status).toBe(200);

		registerDisk(db, { serial: 'SERIAL789', model: 'Fresh Drive', device: '/dev/sdd', pool: 'mypool' });
		expect((db.prepare('SELECT COUNT(*) AS n FROM disks').get() as { n: number }).n).toBe(1);
	});
});

describe('database maintenance — upload ceiling', () => {
	function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
		return new ReadableStream({
			start(c) {
				for (const chunk of chunks) c.enqueue(chunk);
				c.close();
			},
		});
	}

	test('buffers a body that fits under the limit', async () => {
		const out = await readCapped(streamOf(new Uint8Array([1, 2]), new Uint8Array([3])), 10);
		expect(out).toEqual(new Uint8Array([1, 2, 3]));
	});

	test('refuses a body that exceeds the limit, whatever content-length claimed', async () => {
		expect(await readCapped(streamOf(new Uint8Array(8), new Uint8Array(8)), 10)).toBeNull();
	});

	test('gives up on an endless body instead of consuming it', async () => {
		let produced = 0;
		const endless = new ReadableStream<Uint8Array>({
			pull(c) {
				produced++;
				c.enqueue(new Uint8Array(8));
			},
		});
		// Never closes: an unbounded read would hang here rather than fail.
		expect(await readCapped(endless, 10)).toBeNull();
		// A couple of chunks past the ceiling — the stream queues one ahead — not
		// the unbounded number an uncapped reader would have pulled.
		expect(produced).toBeLessThan(5);
	});

	test('treats an absent body as empty rather than an error', async () => {
		expect(await readCapped(null, 10)).toEqual(new Uint8Array());
	});
});

describe('database export — password', () => {
	test('parallel wrong passwords cannot exceed the five-attempt budget', async () => {
		const { app } = await makeApp();
		const cookie = await sessionCookie(app);
		const responses = await Promise.all(
			Array.from({ length: 10 }, () => call(app, cookie, 'export', { body: JSON.stringify({ password: 'nope' }) })),
		);
		expect(responses.filter(r => r.status === 403)).toHaveLength(5);
		expect(responses.filter(r => r.status === 429)).toHaveLength(5);
		for (const res of responses.filter(r => r.status === 429)) expect(res.headers.get('Retry-After')).toBeTruthy();
		expect((await call(app, cookie, 'export')).status).toBe(429);
	});

	test('an API token reaches neither the export nor key minting, whatever its access (#496)', async () => {
		const { app } = await makeApp({ ...CREDS, API_TOKEN: 'demo-api-token', API_TOKEN_ACCESS: 'write' });
		const mint = await app.fetch(
			req('/api/keys', {
				method: 'POST',
				headers: { Authorization: 'Bearer demo-api-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ name: 'demo' }),
			}),
		);
		expect(mint.status).toBe(403);
		const res = await call(app, '', 'export', {
			headers: { Authorization: 'Bearer demo-api-token' },
			body: JSON.stringify({ password: 'hunter22' }),
		});
		expect(res.status).toBe(403);
	});

	test('refused without the admin password, or with a wrong one', async () => {
		const { app } = await makeApp();
		const cookie = await sessionCookie(app);
		expect((await call(app, cookie, 'export', { body: '{}' })).status).toBe(403);
		expect((await call(app, cookie, 'export', { body: JSON.stringify({ password: 'nope' }) })).status).toBe(403);
		expect((await call(app, cookie, 'export')).status).toBe(200);
	});

	test('locks out after five wrong passwords, even with the right one next', async () => {
		const { app } = await makeApp();
		const cookie = await sessionCookie(app);
		for (let i = 0; i < 5; i++) await call(app, cookie, 'export', { body: JSON.stringify({ password: 'nope' }) });
		const res = await call(app, cookie, 'export');
		expect(res.status).toBe(429);
		expect(res.headers.get('Retry-After')).not.toBeNull();
	});
});
