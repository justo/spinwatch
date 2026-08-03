import { describe, test, expect } from 'bun:test';
import { openMemoryDb } from '../index';
import { getOrCreateSessionSecret } from './authState';
import { initAuth, signSession, verifySession } from '../../auth';

describe('persisted session secret', () => {
	test('mints once and returns the same value afterwards', () => {
		const db = openMemoryDb();
		const first = getOrCreateSessionSecret(db);
		expect(first).toMatch(/^[0-9a-f]{64}$/);
		expect(getOrCreateSessionSecret(db)).toBe(first);
	});

	test('sessions survive a restart on the same database', async () => {
		const db = openMemoryDb();
		const load = () => getOrCreateSessionSecret(db);
		const before = await initAuth({ AUTH_USERNAME: 'admin', AUTH_PASSWORD: 'hunter2' } as NodeJS.ProcessEnv, {
			loadPersistedSecret: load,
		});
		const token = await signSession(before, 'admin');

		// Same DB volume, brand-new process (as after a redeploy).
		const after = await initAuth({ AUTH_USERNAME: 'admin', AUTH_PASSWORD: 'hunter2' } as NodeJS.ProcessEnv, {
			loadPersistedSecret: load,
		});
		expect(await verifySession(after, token)).toBe('admin');
	});

	test('AUTH_SECRET still wins over the persisted secret', async () => {
		const db = openMemoryDb();
		const env = { AUTH_USERNAME: 'admin', AUTH_PASSWORD: 'hunter2', AUTH_SECRET: 'from-env' } as NodeJS.ProcessEnv;
		const cfg = await initAuth(env, { loadPersistedSecret: () => getOrCreateSessionSecret(db) });
		const token = await signSession(cfg, 'admin');

		const envOnly = await initAuth(env);
		expect(await verifySession(envOnly, token)).toBe('admin');
	});

	test('a different database invalidates old sessions', async () => {
		const tokenCfg = await initAuth({ AUTH_USERNAME: 'admin', AUTH_PASSWORD: 'hunter2' } as NodeJS.ProcessEnv, {
			loadPersistedSecret: () => getOrCreateSessionSecret(openMemoryDb()),
		});
		const token = await signSession(tokenCfg, 'admin');
		const otherCfg = await initAuth({ AUTH_USERNAME: 'admin', AUTH_PASSWORD: 'hunter2' } as NodeJS.ProcessEnv, {
			loadPersistedSecret: () => getOrCreateSessionSecret(openMemoryDb()),
		});
		expect(await verifySession(otherCfg, token)).toBeNull();
	});
});
