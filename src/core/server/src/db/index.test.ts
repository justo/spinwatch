import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertState, insertWake } from './index';
import {
	startSession,
	touchSession,
	endSession,
	pruneRetention,
	flushIoSessions,
	reconcileOpenIoSessions,
	pruneIoSessions,
	type IoSession,
	type WakeAttribution,
} from './index';
import { queryDiskStates } from './queries/disks';
import { getSessions, queryIoSessions } from './queries/timeline';

function diskIdFor(db: ReturnType<typeof openMemoryDb>, device: string): number {
	return (
		db.prepare('SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL').get(device) as {
			disk_id: number;
		}
	).disk_id;
}

describe('insertWake platter I/O (#302)', () => {
	const IO = {
		reads: 0,
		writes: 3,
		sectors_read: 0,
		sectors_written: 512,
		io_ticks: 40,
		reset: false,
		from: 1_789_700_400,
		to: 1_789_700_460,
	};

	function memberRow(db: ReturnType<typeof openMemoryDb>) {
		return db.prepare('SELECT * FROM wake_event_disks').get() as Record<string, number | null>;
	}

	test('stores the delta and the bracket the probe actually used', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		insertWake(db, { pool: 'tank', disks: [{ device: '/dev/sda', io: IO }] });

		const row = memberRow(db);
		expect(row.io_sampled).toBe(1);
		expect(row.io_reset).toBe(0);
		expect(row.io_writes).toBe(3);
		expect(row.io_sectors_written).toBe(512);
		expect(row.io_ticks).toBe(40);
		expect(row.io_window_from).toBe(1_789_700_400);
		expect(row.io_window_to).toBe(1_789_700_460);
	});

	test('separates a measured zero from no bracketing sample', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		registerDisk(db, { device: '/dev/sdb', pool: 'tank' });

		insertWake(db, { pool: 'tank', disks: [{ device: '/dev/sda', io: { ...IO, writes: 0, sectors_written: 0 } }] });
		insertWake(db, { pool: 'tank', disks: [{ device: '/dev/sdb' }] });

		const rows = db.prepare('SELECT io_sampled, io_writes FROM wake_event_disks ORDER BY wake_event_id').all() as {
			io_sampled: number;
			io_writes: number | null;
		}[];
		expect(rows[0]).toEqual({ io_sampled: 1, io_writes: 0 });
		expect(rows[1]).toEqual({ io_sampled: 0, io_writes: null });
	});

	test('marks a counter that went backwards rather than storing its zero as data', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		insertWake(db, { pool: 'tank', disks: [{ device: '/dev/sda', io: { ...IO, reset: true } }] });
		expect(memberRow(db).io_reset).toBe(1);
	});
});

describe('daemon_sessions helpers', () => {
	test('startSession inserts an open session and returns its id', () => {
		const db = openMemoryDb();
		const id = startSession(db);
		const row = db.prepare('SELECT * FROM daemon_sessions WHERE id=?').get(id) as {
			started_at: number;
			last_seen_at: number;
			ended_at: number | null;
		};
		expect(row.ended_at).toBeNull();
		expect(row.last_seen_at).toBe(row.started_at);
	});

	test('touchSession advances last_seen_at without ending the session', () => {
		const db = openMemoryDb();
		const id = startSession(db);
		db.prepare('UPDATE daemon_sessions SET last_seen_at=started_at-100 WHERE id=?').run(id);
		touchSession(db, id);
		const row = db.prepare('SELECT last_seen_at, started_at, ended_at FROM daemon_sessions WHERE id=?').get(id) as {
			last_seen_at: number;
			started_at: number;
			ended_at: number | null;
		};
		expect(row.last_seen_at).toBeGreaterThanOrEqual(row.started_at);
		expect(row.ended_at).toBeNull();
	});

	test('endSession stamps ended_at', () => {
		const db = openMemoryDb();
		const id = startSession(db);
		endSession(db, id);
		const row = db.prepare('SELECT ended_at FROM daemon_sessions WHERE id=?').get(id) as {
			ended_at: number | null;
		};
		expect(row.ended_at).not.toBeNull();
	});

	test('getSessions returns only sessions overlapping the window, with effective end', () => {
		const db = openMemoryDb();
		// A: [100,200] fully before window. B: [250,350] inside. C: open, last_seen 450.
		db.prepare('INSERT INTO daemon_sessions (id, started_at, last_seen_at, ended_at) VALUES (1,100,200,200)').run();
		db.prepare('INSERT INTO daemon_sessions (id, started_at, last_seen_at, ended_at) VALUES (2,250,350,350)').run();
		db.prepare('INSERT INTO daemon_sessions (id, started_at, last_seen_at, ended_at) VALUES (3,400,450,NULL)').run();

		const rows = getSessions(db, 300, 500);
		const ids = rows.map(r => r.id).sort();
		expect(ids).toEqual([2, 3]);
		// effective end = ended_at ?? last_seen_at
		expect(rows.find(r => r.id === 2)!.effective_end).toBe(350);
		expect(rows.find(r => r.id === 3)!.effective_end).toBe(450);
	});
});

describe('pruneRetention', () => {
	const DAY = 86_400;
	const NOW = 1_000_000_000;

	function countOf(db: ReturnType<typeof openMemoryDb>, table: string): number {
		return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
	}

	function seed(db: ReturnType<typeof openMemoryDb>): number {
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const id = diskIdFor(db, '/dev/sda');
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 100 * DAY); // old
		insertState(db, '/dev/sda', 'IDLE_A', 'spinning', NOW - 10 * DAY); // recent
		insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: NOW - 100 * DAY });
		insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: NOW - 10 * DAY });
		const vdev = db.prepare(
			'INSERT INTO vdev_state_history (disk_id, pool, state, note, recorded_at) VALUES (?, ?, ?, ?, ?)',
		);
		vdev.run(id, 'tank', 'DEGRADED', '', NOW - 100 * DAY); // old
		vdev.run(id, 'tank', 'FAULTED', '', NOW - 10 * DAY); // recent
		return id;
	}

	test('deletes rows older than the cutoff and keeps recent ones', () => {
		const db = openMemoryDb();
		seed(db);
		const res = pruneRetention(db, 90, NOW);
		expect(res).toEqual({ states: 1, wakes: 1, vdevStates: 1 });
		expect(countOf(db, 'disk_states')).toBe(1);
		expect(countOf(db, 'wake_events')).toBe(1);
		// vdev_state_history grows fastest on a failing drive, so leaving it out
		// of the sweep would make retention least effective when it matters most.
		expect(countOf(db, 'vdev_state_history')).toBe(1);
	});

	test('cascades deletes to wake_attributions and wake_event_disks', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: NOW - 100 * DAY,
			attributions: [
				{
					process_name: 'smbd',
					pool: 'tank',
					read_count: 0,
					write_count: 1,
					first_event_at: NOW - 100 * DAY,
					last_event_at: NOW - 100 * DAY,
					confidence: 'high',
				},
			],
		});
		expect(countOf(db, 'wake_event_disks')).toBe(1);

		pruneRetention(db, 90, NOW);
		expect(countOf(db, 'wake_attributions')).toBe(0);
		expect(countOf(db, 'wake_event_disks')).toBe(0);
	});

	test('retentionDays <= 0 keeps everything', () => {
		const db = openMemoryDb();
		seed(db);
		expect(pruneRetention(db, 0, NOW)).toEqual({ states: 0, wakes: 0, vdevStates: 0 });
		expect(countOf(db, 'disk_states')).toBe(2);
		expect(countOf(db, 'wake_events')).toBe(2);
		expect(countOf(db, 'vdev_state_history')).toBe(2);
	});

	test('never touches disks or pool_memberships', () => {
		const db = openMemoryDb();
		seed(db);
		pruneRetention(db, 90, NOW);
		expect(countOf(db, 'disks')).toBe(1);
		expect(countOf(db, 'pool_memberships')).toBe(1);
	});
});

describe('queryDiskStates carry-in anchor', () => {
	test('returns the most recent state before `from` as a carry-in anchor', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const id = diskIdFor(db, '/dev/sda');
		// One transition well before the window; nothing inside it.
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', 1000);

		const rows = queryDiskStates(db, id, { from: 5000, to: 6000, limit: 100 });
		expect(rows).toHaveLength(1);
		expect(rows[0]!.raw_state).toBe('ACTIVE');
		expect(rows[0]!.recorded_at).toBe(1000);
	});

	test('anchor precedes in-window rows and ordering is newest-first', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const id = diskIdFor(db, '/dev/sda');
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', 1000); // anchor (before from)
		insertState(db, '/dev/sda', 'IDLE_A', 'spinning', 5200); // in window
		insertState(db, '/dev/sda', 'STANDBY_Z', 'sleep', 5800); // in window

		const rows = queryDiskStates(db, id, { from: 5000, to: 6000, limit: 100 });
		expect(rows.map(r => r.recorded_at)).toEqual([5800, 5200, 1000]);
		expect(rows[rows.length - 1]!.recorded_at).toBe(1000); // anchor is oldest
	});

	test('no anchor row when a transition exists exactly at `from`', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const id = diskIdFor(db, '/dev/sda');
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', 5000);
		const rows = queryDiskStates(db, id, { from: 5000, to: 6000, limit: 100 });
		// The row at `from` is in-window; there is nothing strictly before it.
		expect(rows).toHaveLength(1);
		expect(rows[0]!.recorded_at).toBe(5000);
	});

	test('without `from`, behaves as a plain newest-first window (no anchor query)', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const id = diskIdFor(db, '/dev/sda');
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', 1000);
		insertState(db, '/dev/sda', 'IDLE_A', 'spinning', 2000);
		const rows = queryDiskStates(db, id, { limit: 100 });
		expect(rows.map(r => r.recorded_at)).toEqual([2000, 1000]);
	});
});

describe('io_sessions helpers (#84)', () => {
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
			sample_count: 1,
			active_seconds: 1,
			open: true,
			...p,
		};
	}

	test('flushIoSessions inserts new sessions and stamps their id', () => {
		const db = openMemoryDb();
		const s = session({ started_at: 1000, ended_at: 1000 });
		const written = flushIoSessions(db, [s]);
		expect(written).toBe(1);
		expect(s.id).not.toBeNull();
		const row = db.prepare('SELECT * FROM io_sessions WHERE id=?').get(s.id) as {
			open: number;
			started_at: number;
		};
		expect(row.open).toBe(1);
		expect(row.started_at).toBe(1000);
	});

	test('flushIoSessions updates an existing session in place (no duplicate row)', () => {
		const db = openMemoryDb();
		const s = session({ started_at: 1000, ended_at: 1000 });
		flushIoSessions(db, [s]);
		s.ended_at = 1060;
		s.read_count = 5;
		s.open = false;
		flushIoSessions(db, [s]);
		const count = (db.prepare('SELECT COUNT(*) AS n FROM io_sessions').get() as { n: number }).n;
		expect(count).toBe(1);
		const row = db.prepare('SELECT * FROM io_sessions WHERE id=?').get(s.id) as {
			ended_at: number;
			read_count: number;
			open: number;
		};
		expect(row.ended_at).toBe(1060);
		expect(row.read_count).toBe(5);
		expect(row.open).toBe(0);
	});

	test('empty flush does no DB work', () => {
		const db = openMemoryDb();
		expect(flushIoSessions(db, [])).toBe(0);
	});

	test('reconcileOpenIoSessions finalizes dangling open rows', () => {
		const db = openMemoryDb();
		flushIoSessions(db, [
			session({ started_at: 1000, ended_at: 1000, open: true }),
			session({ started_at: 2000, ended_at: 2000, open: true }),
		]);
		const finalized = reconcileOpenIoSessions(db);
		expect(finalized).toBe(2);
		const open = (db.prepare('SELECT COUNT(*) AS n FROM io_sessions WHERE open=1').get() as { n: number }).n;
		expect(open).toBe(0);
	});

	test('queryIoSessions returns sessions overlapping the window, pool-scoped', () => {
		const db = openMemoryDb();
		flushIoSessions(db, [
			session({ pool: 'tank', started_at: 1000, ended_at: 1500 }),
			session({ pool: 'pool2', started_at: 1000, ended_at: 1500 }),
			session({ pool: 'tank', started_at: 5000, ended_at: 5500 }), // outside window
		]);
		const all = queryIoSessions(db, { from: 900, to: 2000 });
		expect(all.length).toBe(2);
		const tankOnly = queryIoSessions(db, { pool: 'tank', from: 900, to: 2000 });
		expect(tankOnly.length).toBe(1);
		expect(tankOnly[0]!.pool).toBe('tank');
	});

	test('queryIoSessions joins the identity so the UI can show both names', () => {
		// process_name is the enriched display name; without the raw comm the user
		// has no way back to what `ps` reports on the host.
		const db = openMemoryDb();
		flushIoSessions(db, [
			session({
				pool: 'tank',
				process_name: 'middlewared',
				started_at: 1000,
				ended_at: 1500,
				identity: {
					rawProcess: 'asyncio_loop',
					commandLine: '/usr/bin/python3 /usr/local/bin/middlewared',
					parentProcess: 'init',
					containerId: '',
					containerName: '',
					containerImage: '',
					composeProject: '',
					composeService: '',
					cgroupPath: '',
					runtime: '',
					userId: 0,
					process: 'middlewared',
					samplePath: '/mnt/tank/x',
					knownCause: 'truenas-middlewared',
					kbFingerprint: 'fp',
				},
			}),
		]);
		const [row] = queryIoSessions(db, { from: 900, to: 2000 });
		expect(row!.process_name).toBe('middlewared');
		expect(row!.raw_process).toBe('asyncio_loop');
		expect(row!.known_cause).toBe('truenas-middlewared');
	});

	test('queryIoSessions leaves identity-less sessions null rather than dropping them', () => {
		// Sessions written before identities existed must still appear.
		const db = openMemoryDb();
		flushIoSessions(db, [session({ pool: 'tank', started_at: 1000, ended_at: 1500 })]);
		const [row] = queryIoSessions(db, { from: 900, to: 2000 });
		expect(row).toBeDefined();
		expect(row!.raw_process).toBeNull();
		expect(row!.known_cause).toBeNull();
	});

	// woke_disk joins a session to the wake it caused. The two writers never touch
	// each other, so this is where the link is made — and it has to be the primary
	// attribution, on the same identity, whose events fall inside the session.
	describe('queryIoSessions woke_disk', () => {
		function wake(db: ReturnType<typeof openMemoryDb>, at: number, attr: Partial<WakeAttribution> = {}) {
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

		test('flags the session whose span contains the attributed IO', () => {
			const db = openMemoryDb();
			wake(db, 1200);
			flushIoSessions(db, [session({ started_at: 1100, ended_at: 1400 })]);
			expect(queryIoSessions(db, { from: 1000, to: 2000 })[0]!.woke_disk).toBe(1);
		});

		test('leaves the same process on another dataset alone (#423)', () => {
			const db = openMemoryDb();
			wake(db, 1200);
			flushIoSessions(db, [
				session({ started_at: 1100, ended_at: 1400 }),
				session({ dataset: 'tank', started_at: 1100, ended_at: 1400 }),
			]);
			const rows = queryIoSessions(db, { from: 1000, to: 2000 });
			expect(rows.map(r => [r.dataset, r.woke_disk])).toEqual([
				['tank/shared', 1],
				['tank', 0],
			]);
		});

		test('leaves a same-identity session at an unrelated time alone', () => {
			const db = openMemoryDb();
			wake(db, 1200);
			flushIoSessions(db, [session({ started_at: 8000, ended_at: 8400 })]);
			expect(queryIoSessions(db, { from: 7000, to: 9000 })[0]!.woke_disk).toBe(0);
		});

		test('does not flag a different process running across the same wake', () => {
			const db = openMemoryDb();
			wake(db, 1200);
			flushIoSessions(db, [session({ process_name: 'smbd', started_at: 1100, ended_at: 1400 })]);
			expect(queryIoSessions(db, { from: 1000, to: 2000 })[0]!.woke_disk).toBe(0);
		});

		test('does not flag a same-name process in a different container', () => {
			const db = openMemoryDb();
			wake(db, 1200, { container_id: 'abc123' });
			flushIoSessions(db, [session({ container_id: 'other', started_at: 1100, ended_at: 1400 })]);
			expect(queryIoSessions(db, { from: 1000, to: 2000 })[0]!.woke_disk).toBe(0);
		});

		// A wake window catches every process that happened to be writing; only the
		// one selectPrimary judged the cause turns orange.
		test('ignores a non-primary attribution', () => {
			const db = openMemoryDb();
			wake(db, 1200, { is_primary: false });
			flushIoSessions(db, [session({ started_at: 1100, ended_at: 1400 })]);
			expect(queryIoSessions(db, { from: 1000, to: 2000 })[0]!.woke_disk).toBe(0);
		});

		test('is 0 for every session when nothing woke anything', () => {
			const db = openMemoryDb();
			flushIoSessions(db, [session({ started_at: 1100, ended_at: 1400 })]);
			expect(queryIoSessions(db, { from: 1000, to: 2000 })[0]!.woke_disk).toBe(0);
		});
	});

	test('pruneIoSessions drops sessions ended before the cutoff', () => {
		const db = openMemoryDb();
		const now = 1_000_000;
		flushIoSessions(db, [
			session({ started_at: now - 10 * 86400, ended_at: now - 10 * 86400 }), // old
			session({ started_at: now - 1 * 86400, ended_at: now - 1 * 86400 }), // recent
		]);
		const deleted = pruneIoSessions(db, 7, now);
		expect(deleted).toBe(1);
		expect((db.prepare('SELECT COUNT(*) AS n FROM io_sessions').get() as { n: number }).n).toBe(1);
	});

	test('pruneIoSessions with retentionDays <= 0 keeps everything', () => {
		const db = openMemoryDb();
		flushIoSessions(db, [session({ started_at: 1, ended_at: 1 })]);
		expect(pruneIoSessions(db, 0)).toBe(0);
	});
});
