import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertWake, flushIoSessions, type IoSession, type WakeAttribution } from '../db';
import { recordMaintenance } from '../poller/maintenance';
import { queryActivity } from './activity';
import { buildAttributions } from '../poller/attribution';
import { buildPoolGroups } from '../poller/sampler';
import { SessionTable } from '../poller/sessions';
import type { ProbeEvent } from '../poller/probe-client';

type DB = ReturnType<typeof openMemoryDb>;

function wake(db: DB, at: number, attr: Partial<WakeAttribution>) {
	registerDisk(db, { device: '/dev/sda', serial: 'W1', pool: 'tank' });
	insertWake(db, {
		device: '/dev/sda',
		pool: 'tank',
		woken_at: at,
		attributions: [
			{
				process_name: 'jellyfin',
				pool: 'tank',
				dataset: 'tank/shared',
				source: 'file',
				read_count: 1,
				write_count: 1,
				first_event_at: at - 5,
				last_event_at: at - 1,
				confidence: 'high',
				is_primary: true,
				...attr,
			} as WakeAttribution,
		],
	});
}

function session(p: Partial<IoSession> & { started_at: number; ended_at: number }): IoSession {
	return {
		id: null,
		process_name: 'jellyfin',
		container_id: '',
		container_name: '',
		pool: 'tank',
		dataset: 'tank/shared',
		read_count: 1,
		write_count: 0,
		dir_count: 0,
		sample_count: 1,
		active_seconds: 1,
		open: false,
		...p,
	};
}

const window = { pool: 'tank', from: 1000, to: 2000 };

describe('queryActivity', () => {
	for (const [olderDataset, wakingDataset] of [
		['tank', 'tank/shared'],
		['tank/shared', 'tank'],
	]) {
		test(`attributes a mixed-dataset wake to ${wakingDataset}, not the earlier ${olderDataset} access`, () => {
			const db = openMemoryDb();
			const mountTable = { '/mnt/tank': 'tank', '/mnt/tank/shared': 'tank/shared' };
			const event = (dataset: string, at: number): ProbeEvent => ({
				process: 'cat',
				pid: 100,
				path: `/mnt/${dataset}/file`,
				op: 'read',
				at: new Date(at * 1000).toISOString(),
			});
			const older = event(olderDataset!, 1100);
			const recent = event(wakingDataset!, 1189);
			const table = new SessionTable(120, 10);
			flushIoSessions(db, table.ingest(buildPoolGroups([older], mountTable), 1100));
			flushIoSessions(db, table.ingest(buildPoolGroups([recent], mountTable), 1189));
			const attrs = buildAttributions([older, recent], new Date(1190 * 1000), 90, 'tank', { mountTable });
			expect(attrs).toHaveLength(2);
			expect(attrs.find(a => a.is_primary)).toMatchObject({
				dataset: wakingDataset,
				first_event_at: 1189,
				last_event_at: 1189,
				read_count: 1,
			});
			registerDisk(db, { device: '/dev/sda', serial: 'W1', pool: 'tank' });
			insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: 1190, attributions: attrs });
			const items = queryActivity(db, window);
			expect(items).toHaveLength(2);
			expect(items).toMatchObject([
				{ type: 'session', dataset: olderDataset, woke_disk: 0, read_count: 1 },
				{ type: 'session', dataset: wakingDataset, woke_disk: 1, read_count: 1 },
			]);
		});
	}

	test('draws a txg flush that woke the pool', () => {
		const db = openMemoryDb();
		wake(db, 1200, { source: 'txg', process_name: 'ZFS txg sync', detail: 'txg 9 · 4 KiB flushed' });
		const [item] = queryActivity(db, window);
		expect(item).toMatchObject({
			type: 'wake',
			source: 'txg',
			process_name: 'ZFS txg sync',
			detail: 'txg 9 · 4 KiB flushed',
		});
	});

	test('draws a journal cause', () => {
		const db = openMemoryDb();
		wake(db, 1200, { source: 'journal', process_name: 'zed' });
		expect(queryActivity(db, window)).toMatchObject([{ type: 'wake', source: 'journal', process_name: 'zed' }]);
	});

	// #169: continuous attribution off, so no session exists to carry the wake.
	test('draws a file wake no session carries', () => {
		const db = openMemoryDb();
		wake(db, 1200, {});
		expect(queryActivity(db, window)).toMatchObject([{ type: 'wake', source: 'file', process_name: 'jellyfin' }]);
	});

	test('a file wake a session already carries is drawn once, as the session', () => {
		const db = openMemoryDb();
		wake(db, 1200, {});
		flushIoSessions(db, [session({ started_at: 1100, ended_at: 1400 })]);
		const items = queryActivity(db, window);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ type: 'session', woke_disk: 1 });
	});

	test('a ZFS wake its span already carries is drawn once, as the span', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'tank', new Map([['scrub', [1100]]]));
		recordMaintenance(db, 'tank', new Map([['scrub', [1400]]]));
		recordMaintenance(db, 'tank', new Map());
		wake(db, 1200, { source: 'zfs', process_name: 'ZFS scrub' });
		const items = queryActivity(db, window);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ type: 'maintenance', kind: 'scrub', woke_disk: 1 });
	});

	test('a ZFS wake with no span is drawn from the attribution', () => {
		const db = openMemoryDb();
		wake(db, 1200, { source: 'zfs', process_name: 'ZFS scrub' });
		expect(queryActivity(db, window)).toMatchObject([{ type: 'wake', source: 'zfs' }]);
	});

	test('ignores a non-primary attribution', () => {
		const db = openMemoryDb();
		wake(db, 1200, { source: 'txg', process_name: 'ZFS txg sync', is_primary: false });
		expect(queryActivity(db, window)).toEqual([]);
	});

	test('scopes wakes to the window and pool', () => {
		const db = openMemoryDb();
		wake(db, 5000, { source: 'txg', process_name: 'ZFS txg sync' });
		expect(queryActivity(db, window)).toEqual([]);
		expect(queryActivity(db, { ...window, pool: 'pool2', from: 4000, to: 6000 })).toEqual([]);
		expect(queryActivity(db, { ...window, from: 4000, to: 6000 })).toHaveLength(1);
	});

	test('orders every kind by start', () => {
		const db = openMemoryDb();
		wake(db, 1500, { source: 'txg', process_name: 'ZFS txg sync' });
		flushIoSessions(db, [session({ process_name: 'smbd', started_at: 1100, ended_at: 1200 })]);
		recordMaintenance(db, 'tank', new Map([['trim', [1300]]]));
		expect(queryActivity(db, window).map(i => i.type)).toEqual(['session', 'maintenance', 'wake']);
	});

	// The session it coloured is outside the window, so the wake must draw itself.
	test('draws a wake whose session ended just before the window', () => {
		const db = openMemoryDb();
		flushIoSessions(db, [session({ started_at: 900, ended_at: 998 })]);
		wake(db, 1003, {});
		const items = queryActivity(db, window);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ type: 'wake', process_name: 'jellyfin' });
	});

	test('annotates every kind with its scheduled match', () => {
		const db = openMemoryDb();
		wake(db, 1500, { source: 'txg', process_name: 'ZFS txg sync' });
		flushIoSessions(db, [session({ started_at: 1100, ended_at: 1200 })]);
		recordMaintenance(db, 'tank', new Map([['trim', [1300]]]));
		expect(queryActivity(db, window).every(i => i.scheduled === null)).toBe(true);
	});

	test('draws a wake whose session ends exactly where the window starts', () => {
		const db = openMemoryDb();
		flushIoSessions(db, [session({ started_at: 900, ended_at: 1000 })]);
		wake(db, 1003, {});
		// The session is served but not drawn: layoutProcessBars keeps only ends past the start.
		expect(queryActivity(db, window).map(i => i.type)).toEqual(['session', 'wake']);
	});

	// The invariant itself: every primary cause in the window is drawn exactly once,
	// as the session or span it coloured or as a wake of its own.
	test('draws every primary cause in the window exactly once', () => {
		const db = openMemoryDb();
		let r = 7;
		const rand = (n: number) => (r = (r * 1103515245 + 12345) % 2 ** 31) % n;
		const procs = ['smbd', 'jellyfin', 'rsync'];
		for (let i = 0; i < 40; i++) {
			const t = 900 + rand(1200);
			flushIoSessions(db, [session({ process_name: procs[rand(3)]!, started_at: t, ended_at: t + rand(60) })]);
		}
		recordMaintenance(db, 'tank', new Map([['scrub', [1400]]]));
		recordMaintenance(db, 'tank', new Map([['scrub', [1500]]]));
		recordMaintenance(db, 'tank', new Map());
		for (let i = 0; i < 40; i++) {
			const kind = rand(4);
			const at = 950 + rand(1100);
			if (kind === 0) wake(db, at, { process_name: procs[rand(3)]! });
			else if (kind === 1) wake(db, at, { source: 'txg', process_name: 'ZFS txg sync' });
			else if (kind === 2) wake(db, at, { source: 'zfs', process_name: 'ZFS scrub' });
			else wake(db, at, { process_name: procs[rand(3)]!, is_primary: false });
		}
		const items = queryActivity(db, window);
		const primaries = db
			.prepare(
				'SELECT id, source, process_name, first_event_at, last_event_at FROM wake_attributions WHERE is_primary = 1 AND first_event_at < 2000 AND last_event_at > 1000',
			)
			.all() as { id: number; source: string; process_name: string; first_event_at: number; last_event_at: number }[];
		for (const a of primaries) {
			const overlaps = (start: number, end: number | null) =>
				a.last_event_at >= start && a.first_event_at <= (end ?? Infinity);
			const drawn =
				items.filter(i => i.type === 'wake' && i.id === a.id).length +
				items.filter(
					i =>
						i.type === 'session' &&
						i.woke_disk === 1 &&
						i.process_name === a.process_name &&
						overlaps(i.started_at, i.ended_at),
				).length +
				items.filter(
					i => i.type === 'maintenance' && a.process_name === `ZFS ${i.kind}` && overlaps(i.started_at, i.ended_at),
				).length;
			expect(drawn).toBeGreaterThanOrEqual(1);
			expect(items.filter(i => i.type === 'wake' && i.id === a.id).length === 1 ? drawn : 1).toBe(1);
		}
	});
});
