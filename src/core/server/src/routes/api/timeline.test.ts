import { describe, test, expect } from 'bun:test';
import { openMemoryDb } from '../../db';
import { EventStream } from '../../stream';
import { apiRoutes } from './index';
import { recordMaintenance } from '../../poller/maintenance';

const T = 1_700_000_000;

function app() {
	const db = openMemoryDb();
	recordMaintenance(db, 'pool2', new Map([['scrub', T]]));
	return { db, api: apiRoutes(db, new EventStream()) };
}

const get = (a: ReturnType<typeof app>, path: string) => a.api.request(`http://x${path}`);

describe('GET /zfs/maintenance', () => {
	test('serves spans overlapping the window', async () => {
		const a = app();
		const res = await get(a, `/zfs/maintenance?pool=pool2&from=${T - 100}&to=${T + 100}`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { kind: string; woke_disk: number }[];
		expect(body).toHaveLength(1);
		expect(body[0]!.kind).toBe('scrub');
		expect(body[0]!.woke_disk).toBe(0);
	});

	// #202 put database export/import/reset on POST /maintenance/*. These mean
	// entirely different things, so they must not share a prefix — this pins the
	// separation rather than trusting that method-only disambiguation holds.
	test('does not answer at the database-maintenance prefix', async () => {
		const a = app();
		expect((await get(a, `/maintenance?pool=pool2&from=${T - 100}&to=${T + 100}`)).status).toBe(404);
	});

	test('leaves the database-maintenance routes reachable', async () => {
		const a = app();
		// No auth config is mounted here, so this refuses rather than running —
		// which is still proof the route exists and is not shadowed.
		expect((await a.api.request('http://x/maintenance/export', { method: 'POST' })).status).not.toBe(404);
	});
});
