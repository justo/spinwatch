import { describe, test, expect } from 'bun:test';
import { Hono } from 'hono';
import { openMemoryDb } from '../../db';
import { getPlatformCredential, savePlatformCredential } from '../../db/queries/platformCredential';
import { upsertConfig } from '../../db/queries/config';
import { platformRoutes } from './platform';
import type { ProbeClient, ProbePlatformCredential, ProbePlatformVerdict } from '../../poller/probe-client';

const KEY = '1-supersecretkey';

const ACCEPTED: ProbePlatformVerdict = { ok: true, code: 'ok', message: 'connected and authenticated' };

function makeApp(
	opts: { probe?: 'ok' | 'failing' | 'none'; verdict?: ProbePlatformVerdict | Error; probeInfo?: object | Error } = {},
) {
	const db = openMemoryDb();
	const pushes: ProbePlatformCredential[] = [];
	const validated: ProbePlatformCredential[] = [];
	const probe =
		opts.probe === 'none'
			? null
			: ({
					describe: () => 'fake',
					putPlatformCredential: async (cred: ProbePlatformCredential) => {
						if (opts.probe === 'failing') throw new Error('probe /platform/credential: status 503');
						pushes.push(cred);
					},
					info: async () => {
						if (opts.probeInfo instanceof Error) throw opts.probeInfo;
						return { platform: opts.probeInfo };
					},
					validatePlatformCredential: async (cred: ProbePlatformCredential) => {
						validated.push(cred);
						if (opts.verdict instanceof Error) throw opts.verdict;
						return opts.verdict ?? ACCEPTED;
					},
				} as unknown as ProbeClient);

	const app = new Hono();
	app.route('/api', platformRoutes(db, probe));
	return { app, db, pushes, validated };
}

function put(body: unknown) {
	return new Request('http://x/api/platform/credential', {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
}

const VALID = { host: 'host.docker.internal', username: 'spinwatch', api_key: KEY };

describe('PUT /platform/credential', () => {
	for (const probe of ['none', 'failing', 'ok'] as const) {
		test(`rejects malformed credential fields with probe ${probe}`, async () => {
			const { app, db, pushes, validated } = makeApp({ probe });
			for (const body of [
				null,
				[],
				42,
				...['host', 'username', 'api_key', 'auth_mechanism', 'tls_skip_verify'].map(key => ({ ...VALID, [key]: {} })),
			]) {
				const res = await app.fetch(put(body));
				expect(res.status).toBe(400);
				expect(getPlatformCredential(db)).toBeNull();
			}
			expect(pushes).toHaveLength(0);
			expect(validated).toHaveLength(0);
			db.close();
		});
	}

	test('stores the credential and installs it on the probe', async () => {
		const { app, db, pushes } = makeApp();

		const res = await app.fetch(put({ ...VALID, tls_skip_verify: false, auth_mechanism: 'scram' }));

		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ ok: true, delivered: true });
		expect(getPlatformCredential(db)).toMatchObject({ apiKey: KEY, tlsSkipVerify: false, mechanism: 'scram' });
		expect(pushes).toHaveLength(1);
		expect(pushes[0]?.api_key).toBe(KEY);
	});

	test('still saves when the probe refuses it, and says so', async () => {
		const { app, db } = makeApp({ probe: 'failing' });

		const res = await app.fetch(put(VALID));

		// The poll loop replays the credential every tick, so a probe that is down
		// right now picks it up on its own — "not delivered" is not "not saved".
		expect(res.status).toBe(200);
		const body = (await res.json()) as { delivered: boolean; probe_error: string };
		expect(body.delivered).toBe(false);
		expect(body.probe_error).toContain('503');
		expect(getPlatformCredential(db)?.apiKey).toBe(KEY);
	});

	test('saves with no probe configured at all', async () => {
		const { app, db } = makeApp({ probe: 'none' });

		const res = await app.fetch(put(VALID));

		expect(await res.json()).toMatchObject({ ok: true, delivered: false, probe_error: 'no probe is configured' });
		expect(getPlatformCredential(db)?.apiKey).toBe(KEY);
	});

	test.each([
		[{ ...VALID, username: '  ' }, 'username is required'],
		[{ ...VALID, api_key: '' }, 'api_key is required'],
		[{ ...VALID, auth_mechanism: 'kerberos' }, 'auth_mechanism must be one of'],
	])('rejects an invalid body with an actionable message', async (body, message) => {
		const { app, db, pushes } = makeApp();

		const res = await app.fetch(put(body));

		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toContain(message);
		expect(getPlatformCredential(db)).toBeNull();
		expect(pushes).toHaveLength(0);
	});

	test('a blank address is this NAS’s default one', async () => {
		const { app, db, validated } = makeApp();

		const res = await app.fetch(put({ ...VALID, host: '  ' }));

		expect(res.status).toBe(200);
		expect(validated.at(-1)?.host).toBe('host.docker.internal');
		expect(getPlatformCredential(db)?.host).toBe('host.docker.internal');
	});

	test('an address that is not this NAS comes back with the probe’s code, unstored', async () => {
		const { app, db } = makeApp({
			verdict: { ok: false, code: 'not_this_nas', message: 'elsewhere.lan (192.0.2.9): not this NAS' },
		});

		const res = await app.fetch(put({ ...VALID, host: 'elsewhere.lan' }));

		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: 'not_this_nas' });
		expect(getPlatformCredential(db)).toBeNull();
	});

	test('rejects a body that is not JSON', async () => {
		const { app } = makeApp();

		const res = await app.fetch(
			new Request('http://x/api/platform/credential', {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: 'not json',
			}),
		);

		expect(res.status).toBe(400);
	});
});

describe('GET /platform', () => {
	test('never returns the API key', async () => {
		const { app } = makeApp();
		await app.fetch(put(VALID));

		const res = await app.fetch(new Request('http://x/api/platform'));
		const text = await res.text();

		expect(text).not.toContain(KEY);
		expect(JSON.parse(text)).toMatchObject({
			credential: { configured: true, host: 'host.docker.internal', username: 'spinwatch' },
		});
	});

	test('reports no credential and no verdict on a fresh install', async () => {
		const { app } = makeApp();

		const res = await app.fetch(new Request('http://x/api/platform'));

		// The pre-setup state (#243), not an error.
		expect(await res.json()).toEqual({ credential: null, probe: null });
	});

	test('carries the probe verdict the poll loop stamped', async () => {
		const { app, db } = makeApp();
		upsertConfig(db, {
			probe_platform: JSON.stringify({ state: 'connected', key_configured: true, capabilities: ['disk.query'] }),
		});

		const res = await app.fetch(new Request('http://x/api/platform'));

		expect(await res.json()).toMatchObject({ probe: { state: 'connected', capabilities: ['disk.query'] } });
	});

	// The UI maps this list unguarded and has no error boundary above the card
	// (#254), so a verdict written without one must not reach it as undefined.
	test('substitutes an empty capability list for a verdict that omits one', async () => {
		const { app, db } = makeApp();
		upsertConfig(db, { probe_platform: JSON.stringify({ state: 'connecting', key_configured: true }) });

		const res = await app.fetch(new Request('http://x/api/platform'));

		expect(await res.json()).toMatchObject({ probe: { state: 'connecting', capabilities: [] } });
	});

	test('treats an unparseable stamped verdict as no verdict', async () => {
		const { app, db } = makeApp();
		upsertConfig(db, { probe_platform: '{ truncated' });

		const res = await app.fetch(new Request('http://x/api/platform'));

		expect(await res.json()).toMatchObject({ probe: null });
	});
});

describe('DELETE /platform/credential', () => {
	test('forgets a stored credential', async () => {
		const { app, db } = makeApp();
		await app.fetch(put(VALID));

		const res = await app.fetch(new Request('http://x/api/platform/credential', { method: 'DELETE' }));

		expect(res.status).toBe(200);
		expect(getPlatformCredential(db)).toBeNull();
	});

	test('clears the probe too, rather than leaving it on a key the operator forgot', async () => {
		const { app, pushes } = makeApp();
		await app.fetch(put(VALID));
		expect(pushes).toHaveLength(1);

		await app.fetch(new Request('http://x/api/platform/credential', { method: 'DELETE' }));

		// An all-empty credential is the probe's documented clear; dropping only
		// core's copy would leave the probe authenticating with the old key.
		expect(pushes).toHaveLength(2);
		expect(pushes[1]).toMatchObject({ host: '', username: '', api_key: '' });
	});

	test('reports a probe that would not take the clear', async () => {
		const { app, db } = makeApp({ probe: 'failing' });
		savePlatformCredential(db, { host: 'mynas', username: 'admin', apiKey: KEY });

		const res = await app.fetch(new Request('http://x/api/platform/credential', { method: 'DELETE' }));

		expect(await res.json()).toMatchObject({ ok: true, delivered: false });
		expect(getPlatformCredential(db)).toBeNull();
	});

	test('404s when there is nothing to forget', async () => {
		const { app } = makeApp();

		const res = await app.fetch(new Request('http://x/api/platform/credential', { method: 'DELETE' }));

		expect(res.status).toBe(404);
	});
});

describe('the key is not recoverable through any route', () => {
	test('no method on /platform or /platform/credential returns it', async () => {
		const { app } = makeApp();
		await app.fetch(put(VALID));

		for (const [path, method] of [
			['/api/platform', 'GET'],
			['/api/platform/credential', 'GET'],
			['/api/platform/credential', 'POST'],
			['/api/platform/credential', 'DELETE'],
		] as const) {
			const res = await app.fetch(new Request(`http://x${path}`, { method }));
			expect(await res.text()).not.toContain(KEY);
		}
	});

	test('the config endpoint cannot reach it either', async () => {
		const { app, db } = makeApp();
		await app.fetch(put(VALID));

		// `config` is served wholesale by GET /api/config and takes arbitrary keys
		// on PATCH, which is exactly why the credential is not in it.
		const rows = db.prepare('SELECT key, value FROM config').all() as { key: string; value: string }[];
		expect(JSON.stringify(rows)).not.toContain(KEY);
	});
});

describe('savePlatformCredential is the only writer', () => {
	test('a stored credential survives being read back through the API shape', async () => {
		const { app, db } = makeApp();
		savePlatformCredential(db, { host: 'mynas', username: 'admin', apiKey: KEY });

		const res = await app.fetch(new Request('http://x/api/platform'));
		const body = (await res.json()) as { credential: { host: string; revision: number } };

		expect(body.credential).toMatchObject({ host: 'mynas', revision: 1 });
	});
});

describe('a PUT is validated against the NAS before it is stored (#243)', () => {
	test('the candidate reaches the probe before anything is written', async () => {
		const { app, validated } = makeApp();
		await app.fetch(put(VALID));
		expect(validated).toHaveLength(1);
		expect(validated[0]?.api_key).toBe(KEY);
	});

	test('a key short of a required role is refused, and the response names the role', async () => {
		const { app, db, pushes } = makeApp({
			verdict: {
				ok: false,
				code: 'missing_role',
				message: 'authenticated, but user spinwatch lacks DISK_READ. Add the READONLY_ADMIN role to its privilege',
				privilege: { roles: ['APPS_READ'], full_admin: false, missing_required_roles: ['DISK_READ'] },
			},
		});

		const res = await app.fetch(put(VALID));

		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: 'missing_role' });
		expect(getPlatformCredential(db)).toBeNull();
		expect(pushes).toHaveLength(0);
	});

	test('a rejected key and an unreachable host are told apart', async () => {
		for (const code of ['auth_failed', 'unreachable'] as const) {
			const { app, db } = makeApp({ verdict: { ok: false, code, message: 'no' } });
			const res = await app.fetch(put(VALID));
			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({ code });
			expect(getPlatformCredential(db)).toBeNull();
		}
	});

	test('an over-privileged key is stored, and the advisory rides the response', async () => {
		const { app, db } = makeApp({
			verdict: { ...ACCEPTED, privilege: { roles: ['FULL_ADMIN'], full_admin: true } },
		});

		const res = await app.fetch(put(VALID));

		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ ok: true, privilege: { full_admin: true } });
		expect(getPlatformCredential(db)).toMatchObject({ apiKey: KEY });
	});

	test('a probe that cannot validate does not block the key — the loop replays it', async () => {
		for (const opts of [{ probe: 'none' as const }, { verdict: new Error('probe: status 503') }]) {
			const { app, db } = makeApp(opts);
			expect((await app.fetch(put(VALID))).status).toBe(200);
			expect(getPlatformCredential(db)).toMatchObject({ apiKey: KEY });
		}
	});
});

describe('GET /platform reads the probe, not the poll loop stamp (#243)', () => {
	test('a save is reflected immediately, without waiting for the next tick', async () => {
		const { app, db } = makeApp({ probeInfo: { state: 'connected', key_configured: true, capabilities: [] } });
		// What the loop stamped before the save: no key, because there was none.
		upsertConfig(db, {
			probe_platform: JSON.stringify({ state: 'disabled', key_configured: false, capabilities: [] }),
		});

		await app.fetch(put(VALID));
		const status = (await (await app.fetch(new Request('http://x/api/platform'))).json()) as {
			probe: { state: string } | null;
		};

		expect(status.probe?.state).toBe('connected');
	});

	test('falls back to the stamp when the probe cannot answer', async () => {
		const { app, db } = makeApp({ probeInfo: new Error('probe /info: status 503') });
		upsertConfig(db, {
			probe_platform: JSON.stringify({ state: 'connected', key_configured: true, capabilities: ['disk.query'] }),
		});

		const status = (await (await app.fetch(new Request('http://x/api/platform'))).json()) as {
			probe: { state: string } | null;
		};

		expect(status.probe?.state).toBe('connected');
	});
});
