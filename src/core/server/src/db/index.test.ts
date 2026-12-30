import { describe, expect, test } from 'bun:test';
import { addSession } from '../ioRollup/rollup';
import {
	endSession,
	flushIoSessions,
	type IoSession,
	insertState,
	insertWake,
	openMemoryDb,
	pruneIoSessions,
	pruneRetention,
	reconcileOpenIoSessions,
	registerDisk,
	startSession,
	touchSession,
	type WakeAttribution,
} from './index';
import { getSessions, queryIoSessions } from './queries/timeline';

function diskIdFor(db: ReturnType<typeof openMemoryDb>, device: string): number {
	return (
		db.prepare('SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL').get(device) as {
			disk_id: number;
		}
	).disk_id;
}

test('registerDisk preserves device history when a path is reassigned', () => {
	const db = openMemoryDb();
	const drive = { pool: 'fixture-pool', serial: 'FIXTURE-DRIVE-A' };
	const first = registerDisk(db, { ...drive, device: '/dev/fixture-a' }, 100);
	const second = registerDisk(db, { ...drive, device: '/dev/fixture-b', serial: 'FIXTURE-DRIVE-B' }, 120);
	db.prepare("UPDATE disks SET vdev_state = 'DEGRADED' WHERE id = ?").run(first);
	expect(registerDisk(db, { ...drive, device: '/dev/fixture-b' }, 200)).toBe(first);
	expect(registerDisk(db, { ...drive, device: '/dev/fixture-b' }, 210)).toBe(first);

	expect(db.prepare('SELECT disk_id, device, joined_at, left_at FROM pool_memberships ORDER BY id').all()).toEqual([
		{ disk_id: first, device: '/dev/fixture-a', joined_at: 100, left_at: 200 },
		{ disk_id: second, device: '/dev/fixture-b', joined_at: 120, left_at: 200 },
		{ disk_id: first, device: '/dev/fixture-b', joined_at: 200, left_at: null },
	]);
	expect(db.prepare('SELECT vdev_state FROM disks WHERE id = ?').get(first)).toEqual({ vdev_state: 'DEGRADED' });
});

test('registerDisk clears old pool health when a reused path closed the previous membership', () => {
	const db = openMemoryDb();
	const moved = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'FIXTURE-A' }, 100);
	registerDisk(db, { device: '/dev/sdb', pool: 'tank', serial: 'FIXTURE-B' }, 100);
	db.prepare("UPDATE disks SET vdev_state = 'FAULTED', vdev_read = 3 WHERE id = ?").run(moved);

	registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'FIXTURE-B' }, 200);
	registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'FIXTURE-A' }, 200);

	expect(db.prepare('SELECT vdev_state, vdev_read FROM disks WHERE id = ?').get(moved)).toEqual({
		vdev_state: '',
		vdev_read: 0,
	});
});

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
					source: 'disk_read',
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

	test.each([
		['shorter than history', 7, 1],
		['longer than history', 120, 2],
		['unlimited', 0, 2],
	])('hourly IO is kept as long as the longer of history and sessions: sessions %s', (_, sessionDays, kept) => {
		const db = openMemoryDb();
		for (const age of [100, 10])
			addSession(db, {
				pool: 'tank',
				process_name: 'smbd',
				identity_id: null,
				started_at: NOW - age * DAY,
				ended_at: NOW - age * DAY + 60,
				read_count: 1,
				write_count: 0,
				active_seconds: 60,
			});
		pruneRetention(db, 90, NOW, sessionDays);
		expect(countOf(db, 'io_rollup_hourly')).toBe(kept);
	});

	test('never touches disks or pool_memberships', () => {
		const db = openMemoryDb();
		seed(db);
		pruneRetention(db, 90, NOW);
		expect(countOf(db, 'disks')).toBe(1);
		expect(countOf(db, 'pool_memberships')).toBe(1);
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
			capture_kind: 'ebpf_activity',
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

	test('failed bitmap flush retains pending evidence for an idempotent retry', () => {
		const db = openMemoryDb();
		const pending = new Set([3600, 3601, 3602]);
		const s = session({
			started_at: 3600,
			ended_at: 3602,
			pendingSeconds: pending,
		});
		expect(() =>
			flushIoSessions(db, [s], () => {
				throw new Error('rollback');
			}),
		).toThrow('rollback');
		expect(pending.size).toBe(3);
		expect(db.query('SELECT 1 FROM io_activity_seconds').get()).toBeNull();
		flushIoSessions(db, [s]);
		flushIoSessions(db, [s]);
		const row = db.query<{ seconds: Uint8Array }, []>('SELECT seconds FROM io_activity_seconds').get()!;
		expect(pending.size).toBe(0);
		expect(row.seconds[0]).toBe(0b111);
	});

	test('a failed coverage write rolls back new session rows before assigning their IDs', () => {
		const db = openMemoryDb();
		const s = session({ started_at: 1000, ended_at: 1000 });
		expect(() =>
			flushIoSessions(db, [s], () => {
				throw new Error('coverage write failed');
			}),
		).toThrow('coverage write failed');
		expect(s.id).toBeNull();
		expect(db.query('SELECT id FROM io_sessions').all()).toEqual([]);
		expect(flushIoSessions(db, [s])).toBe(1);
		expect(s.id).not.toBeNull();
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
		const identity = {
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
						identity,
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

		test('flags the session whose span contains the attributed IO', () => {
			const db = openMemoryDb();
			wake(db, 1200);
			flushIoSessions(db, [
				session({
					identity,
					started_at: 1100,
					ended_at: 1400,
				}),
			]);
			expect(queryIoSessions(db, { from: 1000, to: 2000 })[0]!.woke_disk).toBe(1);
		});

		test('leaves the same process on another dataset alone (#423)', () => {
			const db = openMemoryDb();
			wake(db, 1200);
			flushIoSessions(db, [
				session({
					identity,
					started_at: 1100,
					ended_at: 1400,
				}),
				session({ identity, dataset: 'tank', started_at: 1100, ended_at: 1400 }),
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
			flushIoSessions(db, [session({ identity, started_at: 8000, ended_at: 8400 })]);
			expect(queryIoSessions(db, { from: 7000, to: 9000 })[0]!.woke_disk).toBe(0);
		});

		test('does not flag a different process running across the same wake', () => {
			const db = openMemoryDb();
			wake(db, 1200);
			flushIoSessions(db, [
				session({
					identity: { ...identity, rawProcess: 'smbd' },
					process_name: 'smbd',
					started_at: 1100,
					ended_at: 1400,
				}),
			]);
			expect(queryIoSessions(db, { from: 1000, to: 2000 })[0]!.woke_disk).toBe(0);
		});

		test('does not flag a same-name process in a different container', () => {
			const db = openMemoryDb();
			wake(db, 1200, { identity: { ...identity, containerId: 'abc123' }, container_id: 'abc123' });
			flushIoSessions(db, [
				session({
					identity: { ...identity, containerId: 'other' },
					container_id: 'other',
					started_at: 1100,
					ended_at: 1400,
				}),
			]);
			expect(queryIoSessions(db, { from: 1000, to: 2000 })[0]!.woke_disk).toBe(0);
		});

		test('a writer with no stored session dataset needs one run covering its write times and count', () => {
			const db = openMemoryDb();
			wake(db, 1200, { source: 'txg_candidate', write_count: 3 });
			const run = { identity, dataset: null, started_at: 1195, ended_at: 1248, write_count: 3 };
			const marks = () => queryIoSessions(db, { from: 1100, to: 1300 }).map(r => r.woke_disk);
			flushIoSessions(db, [session({ ...run, write_count: 2 }), session({ ...run, started_at: 1196 })]);
			expect(marks()).toEqual([0, 0]);
			flushIoSessions(db, [session(run)]);
			expect(marks().filter(Boolean)).toHaveLength(1);
			flushIoSessions(db, [session({ ...run, started_at: 1194 })]);
			expect(marks()).toEqual([0, 0, 0, 0]);
		});

		test('matches a secondary dataset observed by the persisted session', () => {
			const db = openMemoryDb();
			wake(db, 1200);
			const sample = session({
				identity,
				dataset: null,
				pendingDatasets: new Map([
					['tank/shared', 1199],
					['tank/media', 1198],
				]),
				started_at: 1100,
				ended_at: 1400,
			});
			flushIoSessions(db, [sample]);
			expect(queryIoSessions(db, { from: 1000, to: 2000 })[0]!.woke_disk).toBe(1);
		});

		test('does not match a secondary dataset absent from persisted session observations', () => {
			const db = openMemoryDb();
			wake(db, 1200, { source: 'txg_candidate' });
			const sample = session({
				identity,
				dataset: null,
				pendingDatasets: new Map([['tank/media', 1198]]),
				started_at: 1100,
				ended_at: 1400,
			});
			flushIoSessions(db, [sample]);
			expect(queryIoSessions(db, { from: 1000, to: 2000 })[0]!.woke_disk).toBe(0);
		});

		test('does not guess a session identity from its name', () => {
			const db = openMemoryDb();
			wake(db, 1200);
			flushIoSessions(db, [session({ started_at: 1100, ended_at: 1400 })]);
			expect(queryIoSessions(db, { from: 1000, to: 2000 })[0]!.woke_disk).toBe(0);
		});

		test('leaves a wake with no stored identity separate', () => {
			const db = openMemoryDb();
			wake(db, 1200, { identity: undefined });
			flushIoSessions(db, [session({ identity, started_at: 1100, ended_at: 1400 })]);
			expect(queryIoSessions(db, { from: 1000, to: 2000 })[0]!.woke_disk).toBe(0);
		});

		// A wake window catches every process that happened to be writing; only the
		// one attribution judged the cause turns orange.
		test('ignores a non-primary attribution', () => {
			const db = openMemoryDb();
			wake(db, 1200, { is_primary: false });
			flushIoSessions(db, [session({ identity, started_at: 1100, ended_at: 1400 })]);
			expect(queryIoSessions(db, { from: 1000, to: 2000 })[0]!.woke_disk).toBe(0);
		});

		test('is 0 for every session when nothing woke anything', () => {
			const db = openMemoryDb();
			flushIoSessions(db, [session({ started_at: 1100, ended_at: 1400 })]);
			expect(queryIoSessions(db, { from: 1000, to: 2000 })[0]!.woke_disk).toBe(0);
		});
	});

	test('pruneIoSessions drops only closed sessions ended before the cutoff', async () => {
		const db = openMemoryDb();
		const now = 1_000_000;
		flushIoSessions(db, [
			session({ started_at: now - 10 * 86400, ended_at: now - 10 * 86400, open: false }),
			session({ started_at: now - 1 * 86400, ended_at: now - 1 * 86400, open: false }),
			session({ started_at: now - 10 * 86400, ended_at: now - 10 * 86400, open: true }),
		]);
		const deleted = await pruneIoSessions(db, 7, now);
		expect(deleted).toBe(1);
		expect((db.prepare('SELECT COUNT(*) AS n FROM io_sessions').get() as { n: number }).n).toBe(2);
	});

	function seedExpired(db: ReturnType<typeof openMemoryDb>, count: number) {
		db.prepare(
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
			 INSERT INTO io_sessions (process_name, pool, started_at, ended_at, open, capture_kind)
			 SELECT 'worker', 'tank', i, i, 0, 'ebpf_io' FROM n`,
		).run(count);
	}
	const countRows = (db: ReturnType<typeof openMemoryDb>, table: string) =>
		db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n;

	test('a pruning backlog lets other work run between batches', async () => {
		const db = openMemoryDb();
		seedExpired(db, 2_600);
		db.exec("INSERT INTO io_session_datasets SELECT id, 'tank/a', 1 FROM io_sessions");
		db.exec("INSERT INTO io_session_datasets SELECT id, 'tank/b', 1 FROM io_sessions");
		// Queue a read before pruning starts so it runs on the first yield.
		const request = new Promise<number>(resolve => setImmediate(() => resolve(countRows(db, 'io_sessions'))));
		const pruned = pruneIoSessions(db, 1, 1_000_000);
		const seen = await request;
		expect(seen).toBeGreaterThan(0);
		expect(seen).toBeLessThan(2_600);
		expect(await pruned).toBe(2_600);
		expect(countRows(db, 'io_sessions')).toBe(0);
		expect(countRows(db, 'io_session_datasets')).toBe(0);
	});

	test('pruning ends between batches once its owner is gone', async () => {
		const db = openMemoryDb();
		seedExpired(db, 1_200);
		let live = true;
		const pruned = pruneIoSessions(db, 1, 1_000_000, () => live);
		live = false;
		const left = countRows(db, 'io_sessions');
		expect(left).toBeGreaterThan(0);
		expect(await pruned).toBe(1_200 - left);
		expect(countRows(db, 'io_sessions')).toBe(left);
	});

	test('a failed batch rejects and keeps the batches already committed', async () => {
		const db = openMemoryDb();
		seedExpired(db, 1_200);
		db.exec(`CREATE TRIGGER fail_prune BEFORE DELETE ON io_sessions WHEN OLD.id = 1100
			BEGIN SELECT RAISE(ABORT, 'test prune failure'); END`);
		await expect(pruneIoSessions(db, 1, 1_000_000)).rejects.toThrow('test prune failure');
		const left = countRows(db, 'io_sessions');
		expect(left).toBeGreaterThan(100);
		expect(left).toBeLessThan(1_200);
		db.exec('DROP TRIGGER fail_prune');
		expect(await pruneIoSessions(db, 1, 1_000_000)).toBe(left);
	});

	test('unlimited session retention still expires old busy evidence', async () => {
		const db = openMemoryDb();
		flushIoSessions(db, [session({ started_at: 1, ended_at: 1 })]);
		db.prepare(
			"INSERT INTO io_activity_seconds (pool, hour_start, workload, is_container, seconds) VALUES ('tank', 0, 'worker', 0, zeroblob(450))",
		).run();
		expect(await pruneIoSessions(db, 0, 100_000)).toBe(0);
		expect((db.prepare('SELECT COUNT(*) AS n FROM io_activity_seconds').get() as { n: number }).n).toBe(0);
		expect((db.prepare('SELECT COUNT(*) AS n FROM io_sessions').get() as { n: number }).n).toBe(1);
	});
});
