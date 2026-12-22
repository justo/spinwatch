import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertWake, flushIoSessions, type IoSession, type WakeAttribution } from '../db';
import { recordMaintenance } from '../poller/maintenance';
import { timelineRoutes } from '../routes/api/timeline';
import { queryActivity } from './activity';

type DB = ReturnType<typeof openMemoryDb>;
const IDENTITY = {
	rawProcess: 'jellyfin',
	commandLine: '',
	parentProcess: '',
	containerId: '',
	containerName: '',
	runtime: '',
	userId: null,
	cgroupPath: '/system.slice/jellyfin.service',
	process: 'jellyfin',
	containerImage: '',
	composeProject: '',
	composeService: '',
	knownCause: null,
	kbFingerprint: '',
};

function wake(db: DB, at: number, attr: Partial<WakeAttribution>) {
	registerDisk(db, { device: '/dev/sda', serial: 'W1', pool: 'tank' });
	return insertWake(db, {
		device: '/dev/sda',
		pool: 'tank',
		woken_at: at,
		attributions: [
			{
				process_name: 'jellyfin',
				identity:
					!attr.source || attr.source === 'txg_writer' || attr.source === 'txg_candidate'
						? { ...IDENTITY, rawProcess: attr.process_name ?? 'jellyfin' }
						: undefined,
				pool: 'tank',
				dataset: 'tank/shared',
				source: 'txg_writer',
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
		identity: { ...IDENTITY, rawProcess: p.process_name ?? 'jellyfin' },
		container_id: '',
		container_name: '',
		pool: 'tank',
		dataset: 'tank/shared',
		read_count: 1,
		write_count: 0,
		sample_count: 1,
		active_seconds: 1,
		open: false,
		capture_kind: 'ebpf_activity',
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
		wake(db, 1200, { source: 'journal', process_name: 'zed' });
		expect(queryActivity(db, window)).toMatchObject([{ type: 'wake', source: 'journal', process_name: 'zed' }]);
	});

	// #169: continuous attribution off, so no session exists to carry the wake.
	test('draws a writer wake no session carries', () => {
		const db = openMemoryDb();
		wake(db, 1200, {});
		expect(queryActivity(db, window)).toMatchObject([{ type: 'wake', source: 'txg_writer', process_name: 'jellyfin' }]);
	});

	test('a writer wake a session already carries is drawn once, as the session', () => {
		const db = openMemoryDb();
		wake(db, 1200, {});
		flushIoSessions(db, [session({ started_at: 1100, ended_at: 1400 })]);
		const items = queryActivity(db, window);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			type: 'session',
			woke_disk: 1,
			wake_evidence: [{ source: 'txg_writer', confidence: 'high', detail: null }],
		});
	});

	const readMiss = {
		source: 'disk_read',
		identity: IDENTITY,
		dataset: null,
		first_event_at: 1195,
		last_event_at: 1195,
		write_count: 0,
		detail: 'Read missed the cache',
	} as const;

	test('one three-second run carries its read wake, both call counts and separate misses', () => {
		const db = openMemoryDb();
		const { wakeEventId } = wake(db, 1200, readMiss);
		db.run('UPDATE wake_attributions SET id = 1234');
		expect(queryActivity(db, window)).toMatchObject([
			{ type: 'wake', id: 1234, wake_event_ids: [wakeEventId], source: 'disk_read', read_count: 1 },
		]);
		flushIoSessions(db, [session({ started_at: 1195, ended_at: 1198, read_count: 7, write_count: 3 })]);
		expect(queryActivity(db, window)).toMatchObject([
			{
				type: 'session',
				woke_disk: 1,
				wake_event_ids: [wakeEventId],
				read_count: 7,
				write_count: 3,
				wake_evidence: [{ source: 'disk_read', detail: readMiss.detail, miss_count: 1 }],
			},
		]);
	});

	test('a pool miss just before the first logical read draws once without adding a call', () => {
		const db = openMemoryDb();
		const { wakeEventId } = wake(db, 1200, readMiss);
		flushIoSessions(db, [session({ started_at: 1196, ended_at: 1240, read_count: 8, write_count: 2 })]);
		expect(queryActivity(db, window)).toMatchObject([
			{
				type: 'session',
				started_at: 1196,
				woke_disk: 1,
				wake_event_ids: [wakeEventId],
				read_count: 8,
				write_count: 2,
				wake_evidence: [{ source: 'disk_read', miss_count: 1 }],
			},
		]);
		expect(queryActivity(db, { ...window, to: 1195 })).toMatchObject([{ type: 'wake', wake_event_ids: [wakeEventId] }]);
	});

	test('an overlapping read wins over a next-second read', () => {
		const db = openMemoryDb();
		wake(db, 1200, readMiss);
		flushIoSessions(db, [session({ started_at: 1194, ended_at: 1195 }), session({ started_at: 1196, ended_at: 1200 })]);
		expect(queryActivity(db, window)).toMatchObject([
			{ type: 'session', woke_disk: 1 },
			{ type: 'session', woke_disk: 0 },
		]);
	});

	test('an overlapping write can require a block read without any logical read calls', () => {
		const db = openMemoryDb();
		wake(db, 1200, readMiss);
		flushIoSessions(db, [
			session({ started_at: 1195, ended_at: 1195, read_count: 0, write_count: 2 }),
			session({ started_at: 1196, ended_at: 1197 }),
		]);
		expect(queryActivity(db, window)).toMatchObject([
			{ type: 'session', woke_disk: 1, read_count: 0, write_count: 2, wake_evidence: [{ miss_count: 1 }] },
			{ type: 'session', woke_disk: 0 },
		]);
	});

	test('ambiguous, write-only, distant and unrelated runs cannot take a preceding pool miss', () => {
		for (const runs of [
			[
				session({ started_at: 1196, ended_at: 1200 }),
				session({ started_at: 1196, ended_at: 1201, dataset: 'tank/other' }),
			],
			[session({ started_at: 1196, ended_at: 1197, read_count: 0, write_count: 2 })],
			[session({ started_at: 1197, ended_at: 1200 }), session({ started_at: 1191, ended_at: 1194 })],
			[
				session({ started_at: 1196, ended_at: 1200, pool: 'pool2' }),
				session({ started_at: 1196, ended_at: 1200, identity: { ...IDENTITY, cgroupPath: '/other' } }),
			],
		]) {
			const db = openMemoryDb();
			wake(db, 1200, readMiss);
			flushIoSessions(db, runs);
			const items = queryActivity(db, { from: 1000, to: 2000 });
			expect(items.filter(item => item.type === 'wake')).toHaveLength(1);
			expect(items.some(item => item.type === 'session' && item.woke_disk)).toBe(false);
			db.close();
		}
	});

	test('counts repeated read misses even with identical detail and a write wake on the same session', () => {
		const db = openMemoryDb();
		wake(db, 1200, readMiss);
		wake(db, 1300, { ...readMiss, first_event_at: 1295, last_event_at: 1295, read_count: 2, dataset: 'tank/shared' });
		wake(db, 1400, { source: 'txg_writer' });
		flushIoSessions(db, [session({ started_at: 1190, ended_at: 1400, read_count: 8, write_count: 4 })]);
		expect(queryActivity(db, window)).toMatchObject([
			{
				type: 'session',
				woke_disk: 1,
				wake_event_ids: [1, 2, 3],
				read_count: 8,
				write_count: 4,
				wake_evidence: [
					{ source: 'disk_read', miss_count: 3 },
					{ source: 'txg_writer', miss_count: 0 },
				],
			},
		]);
	});

	test('a shared name, other pool, disjoint run or conflicting dataset cannot take the read wake', () => {
		const db = openMemoryDb();
		wake(db, 1200, { ...readMiss, dataset: 'tank/shared' });
		const span = { started_at: 1195, ended_at: 1198 };
		flushIoSessions(db, [
			session({ ...span, identity: { ...IDENTITY, cgroupPath: '/system.slice/other.service' } }),
			session({ ...span, pool: 'pool2' }),
			session({ ...span, started_at: 1196 }),
			session({ ...span, dataset: 'tank/other' }),
			session({ ...span, capture_kind: 'ebpf_io' }),
		]);
		const items = queryActivity(db, { from: window.from, to: window.to });
		expect(items.filter(i => i.type === 'wake')).toMatchObject([{ source: 'disk_read' }]);
		expect(items.filter(i => i.type === 'session' && i.woke_disk)).toHaveLength(0);
	});

	test('a read with no dataset stays standalone when two runs overlap it', () => {
		const db = openMemoryDb();
		wake(db, 1200, readMiss);
		flushIoSessions(db, [session({ started_at: 1190, ended_at: 1195 }), session({ started_at: 1195, ended_at: 1198 })]);
		const items = queryActivity(db, window);
		expect(items.filter(i => i.type === 'wake')).toHaveLength(1);
		expect(items.filter(i => i.type === 'session' && i.woke_disk)).toHaveLength(0);
	});

	for (const source of ['txg_candidate', 'txg_writer'] as const) {
		test(`${source} stays with the writing service across a session flush and reload`, () => {
			const db = openMemoryDb();
			const evidence =
				source === 'txg_candidate'
					? { source, confidence: 'low' as const, detail: 'Wrote to tank/shared before TXG 41 flushed' }
					: { source, confidence: 'high' as const, detail: 'Verified writer in TXG 41' };
			wake(db, 1200, evidence);
			expect(queryActivity(db, window)).toMatchObject([{ type: 'wake', ...evidence }]);
			const span = { started_at: 1100, ended_at: 1400 };
			flushIoSessions(db, [
				session({ ...span, identity: { ...IDENTITY, cgroupPath: '/system.slice/reader.service' } }),
				session({ ...span, started_at: 1101, read_count: 42, write_count: 17 }),
			]);
			for (let i = 0; i < 2; i++)
				expect(queryActivity(db, window)).toMatchObject([
					{ type: 'session', woke_disk: 0 },
					{ type: 'session', woke_disk: 1, read_count: 42, write_count: 17, wake_evidence: [evidence] },
				]);
		});
	}

	test('a single candidate spanning two disjoint runs stays on one standalone bar', () => {
		const db = openMemoryDb();
		wake(db, 1200, { source: 'txg_candidate', confidence: 'low' });
		flushIoSessions(db, [session({ started_at: 1100, ended_at: 1195 }), session({ started_at: 1199, ended_at: 1201 })]);
		const items = queryActivity(db, window);
		expect(items.filter(i => i.type === 'wake')).toHaveLength(1);
		expect(items.filter(i => i.type === 'session' && i.woke_disk)).toHaveLength(0);
	});

	test('retains evidence for multiple wakes absorbed by one session', () => {
		const db = openMemoryDb();
		wake(db, 1200, { source: 'txg_writer', confidence: 'high', detail: 'Verified writer in TXG 9' });
		wake(db, 1500, { source: 'txg_candidate', confidence: 'medium', detail: 'Candidate before TXG 10' });
		wake(db, 1550, { source: 'txg_writer', confidence: 'high', detail: 'Verified writer in TXG 9' });
		flushIoSessions(db, [session({ started_at: 1100, ended_at: 1600 })]);
		const items = queryActivity(db, window);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			type: 'session',
			woke_disk: 1,
			wake_evidence: [
				{ source: 'txg_writer', confidence: 'high', detail: 'Verified writer in TXG 9' },
				{ source: 'txg_candidate', confidence: 'medium', detail: 'Candidate before TXG 10' },
			],
		});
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

	test('draws causes and sessions touching either edge of the window, for one pool or all', () => {
		const db = openMemoryDb();
		for (const pool of ['tank', 'pool2']) registerDisk(db, { device: `/dev/${pool}`, serial: pool, pool });
		const cause = (name: string, pool: string, first: number, last: number) =>
			insertWake(db, {
				device: `/dev/${pool}`,
				pool,
				woken_at: last + 1,
				attributions: [
					{
						process_name: name,
						identity: { ...IDENTITY, rawProcess: name },
						pool,
						dataset: 'tank/shared',
						source: 'txg_writer',
						read_count: 0,
						write_count: 1,
						first_event_at: first,
						last_event_at: last,
						confidence: 'high',
						is_primary: true,
					} as WakeAttribution,
				],
			});
		const run = (process_name: string, pool: string, started_at: number, ended_at: number) =>
			flushIoSessions(db, [session({ process_name, pool, started_at, ended_at })]);

		cause('left-carried', 'tank', 1000, 1000);
		run('left-carried', 'tank', 900, 1100);
		cause('left-alone', 'tank', 995, 1000);
		cause('left-outside', 'tank', 990, 999);
		cause('whole-window', 'tank', 900, 2100);
		run('whole-window', 'tank', 1400, 1500);
		cause('right-carried', 'tank', 2000, 2000);
		run('right-carried', 'tank', 1900, 2100);
		cause('right-alone', 'tank', 2000, 2010);
		cause('right-outside', 'tank', 2001, 2001);
		cause('other-carried', 'pool2', 1500, 1500);
		run('other-carried', 'pool2', 1400, 1600);
		// The same service ran on tank, which says nothing about a wake of pool2.
		cause('other-alone', 'pool2', 1600, 1600);
		run('other-alone', 'tank', 1550, 1700);

		const drawn = (pool?: string) =>
			queryActivity(db, { from: 1000, to: 2000, pool }).map(i => [
				i.type === 'session' && i.woke_disk ? 'carried' : i.type,
				i.type === 'maintenance' ? i.kind : i.process_name,
			]);
		const tank = {
			before: [
				['carried', 'left-carried'],
				['wake', 'left-alone'],
				['carried', 'whole-window'],
			],
			after: [
				['session', 'other-alone'],
				['carried', 'right-carried'],
				['wake', 'right-alone'],
			],
		};
		expect(drawn('tank')).toEqual([...tank.before, ...tank.after]);
		expect(drawn('pool2')).toEqual([
			['carried', 'other-carried'],
			['wake', 'other-alone'],
		]);
		expect(drawn()).toHaveLength(8);
		expect(drawn().sort()).toEqual([...drawn('tank'), ...drawn('pool2')].sort());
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

test('the activity route reports pending wake checks without changing stored sessions', async () => {
	const db = openMemoryDb();
	try {
		flushIoSessions(db, [session({ started_at: 1195, ended_at: 1196, open: true })]);
		let pending = true;
		const app = timelineRoutes(db, undefined, () => (pending ? 'power' : undefined));
		const read = async () => (await app.request('/activity?pool=tank&from=1000&to=2000')).json();
		expect(await read()).toMatchObject([{ type: 'session', wake_pending: 'power', open: 1, woke_disk: 0 }]);
		pending = false;
		const result = await read();
		expect(result).toMatchObject([{ type: 'session', open: 1, woke_disk: 0 }]);
		expect(result).not.toHaveProperty('0.wake_pending');
	} finally {
		db.close();
	}
});
