import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertWake, flushIoSessions, type IoSession, type WakeAttribution } from '../db';
import { recordMaintenance } from '../poller/maintenance';
import { queryActivity } from './activity';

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
		dataset: 'tank/media',
		read_count: 1,
		write_count: 0,
		sample_count: 1,
		active_seconds: 1,
		open: false,
		...p,
	};
}

const window = { pool: 'tank', from: 1000, to: 2000 };

describe('queryActivity', () => {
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
		wake(db, 1200, { source: 'journal', process_name: 'smartd' });
		expect(queryActivity(db, window)).toMatchObject([{ type: 'wake', source: 'journal', process_name: 'smartd' }]);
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
		recordMaintenance(db, 'tank', new Map([['scrub', 1100]]));
		recordMaintenance(db, 'tank', new Map([['scrub', 1400]]));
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
		recordMaintenance(db, 'tank', new Map([['trim', 1300]]));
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
		recordMaintenance(db, 'tank', new Map([['trim', 1300]]));
		expect(queryActivity(db, window).every(i => i.scheduled === null)).toBe(true);
	});
});
