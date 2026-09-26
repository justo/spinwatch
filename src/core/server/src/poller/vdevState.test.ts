import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk } from '../db';
import { parentDevice, vdevReadingsByDisk, applyVdevState, openPoolMembers } from './vdevState';
import type { PoolHealth } from './probe-client';

// Counters ride with every reading; most tests here are about state, so this
// keeps them from restating three zeroes each time.
const reading = (state: string, note = '', counts: Partial<{ read: number; write: number; cksum: number }> = {}) => ({
	state,
	note,
	read: counts.read ?? 0,
	write: counts.write ?? 0,
	cksum: counts.cksum ?? 0,
});

describe('parentDevice', () => {
	// zpool names members by partition; SpinWatch keys drives by whole disk.
	test.each([
		['/dev/sda1', '/dev/sda'],
		['/dev/sdf1', '/dev/sdf'],
		['/dev/sda', '/dev/sda'],
		['/dev/nvme0n1p2', '/dev/nvme0n1'],
		['/dev/nvme0n1', '/dev/nvme0n1'],
		['/dev/mmcblk0p1', '/dev/mmcblk0'],
		['/dev/md0p1', '/dev/md0'],
		['/dev/loop0p1', '/dev/loop0'],
	])('%s → %s', (input, want) => {
		expect(parentDevice(input)).toBe(want);
	});

	// Must agree with the probe's Go helper of the same name, or a vdev never
	// finds its drive and the whole feature silently does nothing.
	test('matches the probe: a bare disk is left alone', () => {
		expect(parentDevice('/dev/sdaa')).toBe('/dev/sdaa');
	});
});

describe('vdevReadingsByDisk', () => {
	const pools: PoolHealth[] = [
		{
			name: 'pool2',
			health: 'DEGRADED',
			vdevs: [
				{ device: '/dev/sda1', state: 'FAULTED', read: 86, write: 0, cksum: 23, note: 'too many errors' },
				{ device: '/dev/sdc1', state: 'ONLINE', read: 0, write: 0, cksum: 0 },
			],
		},
	];

	test('keys readings by whole disk, not partition', () => {
		const got = vdevReadingsByDisk(pools);
		expect(got.get('/dev/sda')).toEqual(reading('FAULTED', 'too many errors', { read: 86, cksum: 23 }));
		expect(got.get('/dev/sdc')).toEqual(reading('ONLINE'));
		expect(got.has('/dev/sda1')).toBe(false);
	});

	// A probe predating #209 sends no vdev list. That is "no opinion", and must
	// not be mistaken for "every drive is fine".
	test('an older probe contributes nothing rather than a healthy reading', () => {
		expect(vdevReadingsByDisk([{ name: 'pool2', health: 'ONLINE' }]).size).toBe(0);
	});
});

// #287 — `zpool status -L` cannot resolve the link of a device that is gone, so
// the member that failed arrives named by partition UUID. Matched by path alone
// it lands on no drive at all: before this, the drive that actually failed kept
// reading ONLINE while its pool sat DEGRADED.
// #310: an INUSE spare appears twice, and only its data leaf says how the
// drive is. The spares row must not overwrite it.
describe('vdevReadingsByDisk with spares', () => {
	test('a spares row never becomes a drive reading', () => {
		const got = vdevReadingsByDisk([
			{
				name: 'pool1',
				health: 'DEGRADED',
				vdevs: [
					{ device: '/dev/sdf1', state: 'ONLINE', read: 0, write: 0, cksum: 0, class: 'data' },
					{
						device: '/dev/sdf1',
						state: 'INUSE',
						read: 0,
						write: 0,
						cksum: 0,
						class: 'spare',
						note: 'currently in use',
					},
					{ device: '/dev/sdg1', state: 'AVAIL', read: 0, write: 0, cksum: 0, class: 'spare' },
				],
			},
		]);
		expect(got.get('/dev/sdf')).toEqual(reading('ONLINE'));
		expect(got.has('/dev/sdg')).toBe(false);
	});
});

describe('vdevReadingsByDisk with memberships', () => {
	const PARTUUID = '/dev/disk/by-partuuid/11111111-2222-3333-4444-555555555555';
	const members = [
		{ pool: 'pool2', device: '/dev/sda' },
		{ pool: 'pool2', device: '/dev/sdc' },
	];

	test('attributes a partuuid-named member to the pool member with no leaf', () => {
		const pools: PoolHealth[] = [
			{
				name: 'pool2',
				health: 'DEGRADED',
				vdevs: [
					{ device: PARTUUID, state: 'OFFLINE', read: 0, write: 0, cksum: 0 },
					{ device: '/dev/sdc1', state: 'ONLINE', read: 0, write: 0, cksum: 0 },
				],
			},
		];
		const got = vdevReadingsByDisk(pools, members);
		expect(got.get('/dev/sda')).toEqual(reading('OFFLINE'));
		expect(got.has(PARTUUID)).toBe(false);
	});

	// Two unplaceable leaves against two members with no leaf: either assignment
	// is a guess. Both are marked instead, since both are members ZFS is not
	// naming and neither may keep its last good reading.
	test('marks every unmatched member when the assignment is ambiguous', () => {
		const pools: PoolHealth[] = [
			{
				name: 'pool2',
				health: 'DEGRADED',
				vdevs: [
					{ device: PARTUUID, state: 'OFFLINE', read: 0, write: 0, cksum: 0 },
					{ device: '/dev/disk/by-partuuid/other', state: 'UNAVAIL', read: 0, write: 0, cksum: 0 },
				],
			},
		];
		const got = vdevReadingsByDisk(pools, members);
		expect(got.get('/dev/sda')?.state).toBe('UNRESOLVED');
		expect(got.get('/dev/sdc')?.state).toBe('UNRESOLVED');
	});

	// An operator allowlisting drives by /dev/disk/by-id registers them under
	// that path, so no leaf ever matches. That is an attribution gap on a
	// healthy pool, and reporting every drive as a problem would be worse than
	// the gap.
	test('leaves a healthy pool alone when nothing matches', () => {
		const pools: PoolHealth[] = [
			{
				name: 'pool2',
				health: 'ONLINE',
				vdevs: [{ device: '/dev/disk/by-id/ata-MODEL_SERIAL123-part1', state: 'ONLINE', read: 0, write: 0, cksum: 0 }],
			},
		];
		expect(vdevReadingsByDisk(pools, members).size).toBe(0);
	});

	// A log or cache SSD is a leaf zpool names by kernel path and SpinWatch does
	// not monitor. It is not a member gone missing, so it must not be counted as
	// one of the leaves the fallbacks assign.
	test('an unmonitored kernel-named leaf is not treated as a missing member', () => {
		const pools: PoolHealth[] = [
			{
				name: 'pool2',
				health: 'DEGRADED',
				vdevs: [
					{ device: '/dev/sda1', state: 'ONLINE', read: 0, write: 0, cksum: 0 },
					{ device: '/dev/nvme0n1p1', state: 'FAULTED', read: 0, write: 0, cksum: 0 },
				],
			},
		];
		const got = vdevReadingsByDisk(pools, members);
		expect(got.get('/dev/sdc')).toBeUndefined();
		expect(got.get('/dev/sda')).toEqual(reading('ONLINE'));
	});

	test("memberships in another pool never absorb this pool's leaves", () => {
		const pools: PoolHealth[] = [
			{
				name: 'backup',
				health: 'DEGRADED',
				vdevs: [{ device: PARTUUID, state: 'OFFLINE', read: 0, write: 0, cksum: 0 }],
			},
		];
		expect(vdevReadingsByDisk(pools, members).size).toBe(0);
	});

	test('openPoolMembers returns open memberships that have a pool', () => {
		const d = openMemoryDb();
		registerDisk(d, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });
		registerDisk(d, { device: '/dev/sdd', pool: null, serial: 'S-D' });
		expect(openPoolMembers(d)).toEqual([{ pool: 'pool2', device: '/dev/sda' }]);
	});

	// The acceptance criterion of #287, end to end.
	test('a member that goes OFFLINE reaches the disk row and the history', () => {
		const d = openMemoryDb();
		registerDisk(d, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });
		registerDisk(d, { device: '/dev/sdc', pool: 'pool2', serial: 'S-C' });
		const pools: PoolHealth[] = [
			{
				name: 'pool2',
				health: 'DEGRADED',
				vdevs: [
					{ device: PARTUUID, state: 'OFFLINE', read: 0, write: 0, cksum: 0 },
					{ device: '/dev/sdc1', state: 'ONLINE', read: 0, write: 0, cksum: 0 },
				],
			},
		];
		applyVdevState(d, vdevReadingsByDisk(pools, openPoolMembers(d)), 1000);

		expect(d.prepare('SELECT vdev_state FROM disks WHERE serial = ?').get('S-A')).toEqual({ vdev_state: 'OFFLINE' });
		expect(d.prepare('SELECT state FROM vdev_state_history WHERE disk_id = 1').all()).toEqual([{ state: 'OFFLINE' }]);
	});
});

describe('applyVdevState', () => {
	function db() {
		const d = openMemoryDb();
		registerDisk(d, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });
		registerDisk(d, { device: '/dev/sdc', pool: 'pool2', serial: 'S-C' });
		return d;
	}
	const read = (d: ReturnType<typeof db>, serial: string) =>
		d.prepare('SELECT vdev_state, vdev_note FROM disks WHERE serial = ?').get(serial) as {
			vdev_state: string;
			vdev_note: string;
		};

	test('stamps state and note onto the matching disk', () => {
		const d = db();
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', 'too many errors')]]));
		expect(read(d, 'S-A')).toEqual({ vdev_state: 'FAULTED', vdev_note: 'too many errors' });
	});

	test('leaves unmentioned disks untouched', () => {
		const d = db();
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', '')]]));
		expect(read(d, 'S-C').vdev_state).toBe('');
	});

	// Absence means the pool's status could not be read — not that a previously
	// faulted drive recovered. Clearing on absence would make a failing drive
	// flicker back to healthy every time a zpool call failed.
	test('an empty reading set clears nothing', () => {
		const d = db();
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', 'x')]]));
		applyVdevState(d, new Map());
		expect(read(d, 'S-A').vdev_state).toBe('FAULTED');
	});

	test('a later reading overwrites an earlier one', () => {
		const d = db();
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', 'x')]]));
		applyVdevState(d, new Map([['/dev/sda', reading('ONLINE', '')]]));
		expect(read(d, 'S-A')).toEqual({ vdev_state: 'ONLINE', vdev_note: '' });
	});

	// Counters are stored so the UI can say how bad it got. They never grade
	// severity — that is the state string's job — but "FAULTED" with 86 read
	// errors reads very differently from "FAULTED" with none.
	test('stamps the error counters alongside the state', () => {
		const d = db();
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', 'too many errors', { read: 86, cksum: 23 })]]));
		expect(d.prepare('SELECT vdev_read, vdev_write, vdev_cksum FROM disks WHERE serial = ?').get('S-A')).toEqual({
			vdev_read: 86,
			vdev_write: 0,
			vdev_cksum: 23,
		});
	});

	test('a recovered drive has its counters cleared with its state', () => {
		const d = db();
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', 'x', { read: 86, cksum: 23 })]]));
		applyVdevState(d, new Map([['/dev/sda', reading('ONLINE')]]));
		expect(d.prepare('SELECT vdev_read, vdev_cksum FROM disks WHERE serial = ?').get('S-A')).toEqual({
			vdev_read: 0,
			vdev_cksum: 0,
		});
	});

	test('a device with no disk row is ignored, not an error', () => {
		const d = db();
		expect(() => applyVdevState(d, new Map([['/dev/sdz', reading('FAULTED', '')]]))).not.toThrow();
	});
});

describe('vdev state across a pool change', () => {
	// A faulted drive that gets pulled reports with no pool on the next tick, so
	// no vdev list ever mentions it again and applyVdevState never touches it.
	// Left alone it stays FAULTED forever and the UI tints a red timeline for a
	// pool the drive is not in.
	test('leaving a pool clears the reading', () => {
		const d = openMemoryDb();
		registerDisk(d, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', 'too many errors', { read: 86, cksum: 23 })]]));

		registerDisk(d, { device: '/dev/sda', pool: null, serial: 'S-A' });

		expect(
			d.prepare('SELECT vdev_state, vdev_note, vdev_read, vdev_cksum FROM disks WHERE serial = ?').get('S-A'),
		).toEqual({ vdev_state: '', vdev_note: '', vdev_read: 0, vdev_cksum: 0 });
	});

	test('a reading survives a poll that changes nothing', () => {
		const d = openMemoryDb();
		registerDisk(d, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', 'too many errors')]]));

		registerDisk(d, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });

		expect(
			(d.prepare('SELECT vdev_state FROM disks WHERE serial = ?').get('S-A') as { vdev_state: string }).vdev_state,
		).toBe('FAULTED');
	});
});

// A replacement erases the current vdev_* columns by design (registerDisk
// clears them), so the transition log beside them is the only place the record
// of a drive degrading survives the swap that makes it worth having.
describe('applyVdevState history', () => {
	const withDisk = () => {
		const db = openMemoryDb();
		const diskId = registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL_X' });
		return { db, diskId };
	};
	const history = (db: ReturnType<typeof openMemoryDb>) =>
		db
			.prepare('SELECT disk_id, pool, state, note, vdev_read, vdev_cksum FROM vdev_state_history ORDER BY id')
			.all() as { disk_id: number; pool: string; state: string; note: string; vdev_read: number; vdev_cksum: number }[];

	test('records the first reading, then nothing while it repeats', () => {
		const { db } = withDisk();
		for (const at of [100, 200, 300]) {
			applyVdevState(db, new Map([['/dev/sdb', reading('ONLINE')]]), at);
		}
		expect(history(db)).toHaveLength(1);
	});

	test('records a climbing counter even when the state has not moved', () => {
		const { db } = withDisk();
		applyVdevState(db, new Map([['/dev/sdb', reading('ONLINE', '', { cksum: 1 })]]), 100);
		applyVdevState(db, new Map([['/dev/sdb', reading('ONLINE', '', { cksum: 6 })]]), 200);
		applyVdevState(db, new Map([['/dev/sdb', reading('ONLINE', '', { cksum: 12 })]]), 300);
		expect(history(db).map(r => r.vdev_cksum)).toEqual([1, 6, 12]);
	});

	test('keeps the whole decline after the drive is replaced', () => {
		const { db } = withDisk();
		applyVdevState(db, new Map([['/dev/sdb', reading('ONLINE')]]), 100);
		applyVdevState(db, new Map([['/dev/sdb', reading('DEGRADED', '', { cksum: 9 })]]), 200);
		applyVdevState(db, new Map([['/dev/sdb', reading('FAULTED', 'too many errors', { cksum: 42 })]]), 300);

		registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL_Y' });

		const rows = history(db);
		expect(rows.map(r => r.state)).toEqual(['ONLINE', 'DEGRADED', 'FAULTED']);
		expect(rows.at(-1)).toMatchObject({ vdev_cksum: 42, pool: 'pool2', note: 'too many errors' });
	});

	test('writes nothing for a device with no open membership', () => {
		const { db } = withDisk();
		expect(applyVdevState(db, new Map([['/dev/sdz', reading('FAULTED')]]), 100)).toBe(0);
		expect(history(db)).toHaveLength(0);
	});

	test('attributes post-swap readings to the replacement, not the drive it replaced', () => {
		const { db, diskId } = withDisk();
		applyVdevState(db, new Map([['/dev/sdb', reading('FAULTED')]]), 100);
		const replacement = registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL_Y' });
		applyVdevState(db, new Map([['/dev/sdb', reading('ONLINE', 'resilvering')]]), 200);

		expect(history(db).map(r => [r.disk_id, r.state])).toEqual([
			[diskId, 'FAULTED'],
			[replacement, 'ONLINE'],
		]);
	});
});
