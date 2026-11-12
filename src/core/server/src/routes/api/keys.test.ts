import { describe, test, expect } from 'bun:test';
import { Hono } from 'hono';
import { openMemoryDb } from '../../db';
import { initAuth, authMiddleware } from '../../auth';
import { bootstrapAdminAccount } from '../../auth/bootstrap';
import { getAdminAccount } from '../../db/queries/adminAccount';
import { authRoutes } from '../auth';
import { apiRoutes } from '.';
import { EventStream } from '../../stream';
import { createApiKey, deleteApiKey, listApiKeys, verifyApiKey, hashToken } from '../../db/queries/apiKeys';

const CREDS = { AUTH_USERNAME: 'admin', AUTH_PASSWORD: 'hunter22', AUTH_SECRET: 'test-secret' };

// Wires a web app exactly like index.ts: public auth routes, the guard, then the
// real API — with a DB-backed key verifier attached, as index.ts does at boot.
async function makeApp() {
	const db = openMemoryDb();
	await bootstrapAdminAccount(db, CREDS as NodeJS.ProcessEnv, { log: () => {}, warn: () => {} });
	const cfg = await initAuth(CREDS as NodeJS.ProcessEnv, { loadAccount: () => getAdminAccount(db) });
	cfg.verifyApiKey = token => verifyApiKey(db, token);
	const app = new Hono();
	app.route('/api/auth', authRoutes(cfg));
	app.use('/api/*', authMiddleware(cfg));
	app.route('/api', apiRoutes(db, new EventStream()));
	return { app, db };
}

function req(path: string, init?: RequestInit) {
	return new Request(`http://localhost${path}`, init);
}

// Logs in and returns the bare session cookie for authenticated requests.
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

describe('api keys — query layer', () => {
	test('create → verify → revoke lifecycle', () => {
		const db = openMemoryDb();
		const { key, token } = createApiKey(db, 'ci');

		expect(token.startsWith('sw_')).toBe(true);
		expect(key.name).toBe('ci');
		expect(token.startsWith(key.prefix)).toBe(true);
		expect(key.last_used_at).toBeNull();

		expect(listApiKeys(db)).toHaveLength(1);
		expect(verifyApiKey(db, token)).toEqual({ principal: 'key:ci', access: 'read' });
		expect(verifyApiKey(db, 'sw_bogus')).toBeNull();
		expect(verifyApiKey(db, 'not-even-a-token')).toBeNull();

		// A successful verify stamps last_used_at.
		expect(listApiKeys(db)[0]!.last_used_at).not.toBeNull();

		expect(deleteApiKey(db, key.id)).toBe(true);
		expect(verifyApiKey(db, token)).toBeNull();
		expect(deleteApiKey(db, key.id)).toBe(false);
	});

	test('only the hash is stored, never the plaintext token', () => {
		const db = openMemoryDb();
		const { token } = createApiKey(db, 'x');
		const row = db.prepare('SELECT key_hash FROM api_keys').get() as { key_hash: string };
		expect(row.key_hash).toBe(hashToken(token));
		expect(row.key_hash).not.toContain(token);
	});
});

describe('api keys — auth', () => {
	test('a minted key authenticates via Bearer and X-API-Key', async () => {
		const { app, db } = await makeApp();
		const { token } = createApiKey(db, 'script');

		const bearer = await app.fetch(req('/api/config', { headers: { authorization: `Bearer ${token}` } }));
		expect(bearer.status).toBe(200);

		const apiKey = await app.fetch(req('/api/config', { headers: { 'x-api-key': token } }));
		expect(apiKey.status).toBe(200);
	});

	test('a revoked key no longer authenticates', async () => {
		const { app, db } = await makeApp();
		const { key, token } = createApiKey(db, 'temp');
		deleteApiKey(db, key.id);
		const res = await app.fetch(req('/api/config', { headers: { authorization: `Bearer ${token}` } }));
		expect(res.status).toBe(401);
	});
});

describe('api keys — access (#496)', () => {
	test('a key is read-only unless minted with write access, and the listing says which', async () => {
		const { app } = await makeApp();
		const cookie = await sessionCookie(app);
		const mint = async (body: unknown) =>
			(await (
				await app.fetch(
					req('/api/keys', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json', cookie },
						body: JSON.stringify(body),
					}),
				)
			).json()) as { token: string; access: string };
		const reader = await mint({ name: 'dash' });
		const writer = await mint({ name: 'ops', access: 'write' });
		expect(reader.access).toBe('read');
		expect(writer.access).toBe('write');

		const patch = (token: string) =>
			app.fetch(
				req('/api/config', {
					method: 'PATCH',
					headers: { authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
					body: JSON.stringify({ poll_interval_seconds: '60' }),
				}),
			);
		expect((await patch(reader.token)).status).toBe(403);
		expect((await patch(writer.token)).status).toBe(200);

		const list = (await (await app.fetch(req('/api/keys', { headers: { cookie } }))).json()) as { access: string }[];
		expect(list.map(k => k.access).sort()).toEqual(['read', 'write']);
	});

	test('an unknown access is refused', async () => {
		const { app } = await makeApp();
		const cookie = await sessionCookie(app);
		const res = await app.fetch(
			req('/api/keys', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', cookie },
				body: JSON.stringify({ name: 'x', access: 'admin' }),
			}),
		);
		expect(res.status).toBe(400);
	});
});

describe('api keys — management endpoints', () => {
	test('managing keys requires authentication', async () => {
		const { app } = await makeApp();
		expect((await app.fetch(req('/api/keys'))).status).toBe(401);
	});

	test('POST mints a key (token returned once), listing hides the secret, DELETE revokes', async () => {
		const { app } = await makeApp();
		const cookie = await sessionCookie(app);

		const create = await app.fetch(
			req('/api/keys', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', cookie },
				body: JSON.stringify({ name: 'laptop' }),
			}),
		);
		expect(create.status).toBe(201);
		const created = (await create.json()) as { id: number; name: string; token: string };
		expect(created.name).toBe('laptop');
		expect(created.token.startsWith('sw_')).toBe(true);

		const list = (await (await app.fetch(req('/api/keys', { headers: { cookie } }))).json()) as Record<
			string,
			unknown
		>[];
		expect(list).toHaveLength(1);
		expect(list[0]!.token).toBeUndefined();
		expect(list[0]!.prefix).toBeTruthy();

		const del = await app.fetch(req(`/api/keys/${created.id}`, { method: 'DELETE', headers: { cookie } }));
		expect(del.status).toBe(200);
		expect(await (await app.fetch(req('/api/keys', { headers: { cookie } }))).json()).toHaveLength(0);
	});

	test('POST rejects a blank name', async () => {
		const { app } = await makeApp();
		const cookie = await sessionCookie(app);
		const res = await app.fetch(
			req('/api/keys', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', cookie },
				body: JSON.stringify({ name: '   ' }),
			}),
		);
		expect(res.status).toBe(400);
	});

	test('DELETE of an unknown id is 404', async () => {
		const { app } = await makeApp();
		const cookie = await sessionCookie(app);
		const res = await app.fetch(req('/api/keys/9999', { method: 'DELETE', headers: { cookie } }));
		expect(res.status).toBe(404);
	});
});
