import { describe, test, expect } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { openMemoryDb } from '../../db';
import { EventStream } from '../../stream';
import { apiRoutes } from './index';
import { recordMaintenance } from '../../poller/maintenance';
import { zfsAttributionLabel } from '../../poller/attribution/causes/zfs';
import type { GuidanceView as Guidance } from '../../poller/attribution/knowledge/registry';

const T = 1_700_000_000;

function app() {
	const db = openMemoryDb();
	return { db, api: apiRoutes(db, new EventStream()) };
}

const get = (a: ReturnType<typeof app>, path: string) => a.api.request(`http://x${path}`);

function wake(db: Database, at: number): number {
	db.prepare("INSERT INTO wake_events (woken_at, pool) VALUES (?, 'pool2')").run(at);
	return Number((db.prepare('SELECT MAX(id) AS id FROM wake_events').get() as { id: number }).id);
}

function attribution(
	db: Database,
	o: { source: string; name: string; at: number; primary?: boolean; detail?: string | null },
) {
	const id = wake(db, o.at);
	db.prepare(
		`INSERT INTO wake_attributions
       (wake_event_id, process_name, pool, source, read_seconds, write_seconds,
        first_event_at, last_event_at, confidence, is_primary, detail)
     VALUES (?, ?, 'pool2', ?, 0, 0, ?, ?, 'high', ?, ?)`,
	).run(id, o.name, o.source, o.at, o.at + 30, o.primary === false ? 0 : 1, o.detail ?? null);
}

type Body = {
	kind: string;
	operation: string | null;
	activity: { events: number; wakes: number; pools: string[] };
	events: {
		pool: string | null;
		startedAt: number;
		endedAt: number | null;
		wokeDisk: boolean;
		detail: string | null;
	}[];
};

describe('GET /causes/:source/:name', () => {
	test('serves a ZFS maintenance cause from the spans the probe watched', async () => {
		const a = app();
		recordMaintenance(a.db, 'pool2', new Map([['scrub', [T]]]));

		const body = (await (
			await get(a, `/causes/zfs/${encodeURIComponent(zfsAttributionLabel('scrub'))}`)
		).json()) as Body;
		expect(body.kind).toBe('maintenance');
		expect(body.operation).toBe('scrub');
		expect(body.activity.events).toBe(1);
		expect(body.activity.pools).toEqual(['pool2']);
		expect(body.events[0]!.endedAt).toBeNull(); // still running
	});

	test('a scrub that woke nothing still has a page', async () => {
		// The spans record what ran; the attributions only what woke a disk.
		const a = app();
		recordMaintenance(a.db, 'pool2', new Map([['trim', [T]]]));

		const res = await get(a, '/causes/zfs/ZFS%20trim');
		expect(res.status).toBe(200);
		expect(((await res.json()) as Body).activity.wakes).toBe(0);
	});

	test('counts the wakes it was the primary cause of', async () => {
		const a = app();
		recordMaintenance(a.db, 'pool2', new Map([['scrub', [T]]]));
		attribution(a.db, { source: 'zfs', name: 'ZFS scrub', at: T + 10 });
		attribution(a.db, { source: 'zfs', name: 'ZFS scrub', at: T + 20, primary: false });

		const body = (await (await get(a, '/causes/zfs/ZFS%20scrub')).json()) as Body;
		expect(body.activity.wakes).toBe(1);
	});

	test('a journal cause is served from its attributions, with the captured line', async () => {
		const a = app();
		attribution(a.db, { source: 'journal', name: 'zed', at: T, detail: 'zed.service · scrub_start' });

		const body = (await (await get(a, '/causes/journal/zed')).json()) as Body;
		expect(body.kind).toBe('attribution');
		expect(body.operation).toBeNull();
		expect(body.activity.events).toBe(1);
		expect(body.events[0]!.detail).toBe('zed.service · scrub_start');
		// An attribution window is not a run: it ends at the last event seen.
		expect(body.events[0]!.endedAt).toBe(T + 30);
	});

	test('a name nothing was ever recorded under is a 404, not a page of zeroes', async () => {
		const a = app();
		expect((await get(a, '/causes/journal/never-seen')).status).toBe(404);
	});

	test('rejects a source that is not a non-file cause', async () => {
		const a = app();
		expect((await get(a, '/causes/file/middlewared')).status).toBe(400);
	});

	test('carries the guidance a static id names, in the shape an identity carries its program (#182)', async () => {
		const a = app();
		attribution(a.db, { source: 'txg', name: 'ZFS txg sync', at: T });
		attribution(a.db, { source: 'journal', name: 'zed', at: T });

		const txg = (await (await get(a, '/causes/txg/ZFS%20txg%20sync')).json()) as { guidance: Guidance | null };
		expect(txg.guidance?.id).toBe('zfs-txg-sync');
		expect(Object.keys(txg.guidance!).sort()).toEqual(
			['advice', 'category', 'docs_url', 'expected', 'id', 'label', 'sources'].sort(),
		);

		const zed = (await (await get(a, '/causes/journal/zed')).json()) as { guidance: Guidance | null };
		expect(zed.guidance?.id).toBe('zed');
	});

	test('guidance is served by cause key without a recorded event', async () => {
		const a = app();
		const scrub = (await (await get(a, '/knowledge/guidance/zfs/ZFS%20scrub')).json()) as {
			guidance: Guidance | null;
		};
		expect(scrub.guidance?.id).toBe('zfs-scrub');
		expect(scrub.guidance?.expected).toBe(true);
		expect(scrub.guidance?.sources.length).toBeGreaterThan(0);

		const zed = (await (await get(a, '/knowledge/guidance/journal/zed')).json()) as { guidance: Guidance | null };
		expect(zed.guidance?.id).toBe('zed');

		const none = (await (await get(a, '/knowledge/guidance/journal/unrecognised-daemon')).json()) as {
			guidance: Guidance | null;
		};
		expect(none.guidance).toBeNull();
	});

	test('a ZFS label with wakes but no watched spans falls back to its attributions', async () => {
		// A probe too old to report maintenance activity still produced the wakes.
		const a = app();
		attribution(a.db, { source: 'zfs', name: 'ZFS scrub', at: T });

		const body = (await (await get(a, '/causes/zfs/ZFS%20scrub')).json()) as Body;
		expect(body.kind).toBe('attribution');
		expect(body.activity.events).toBe(1);
		expect(body.events).toHaveLength(1);
	});
});
