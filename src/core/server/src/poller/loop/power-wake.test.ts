import { expect, test } from 'bun:test';
import { matchSpec } from '@spinwatch/hdddb';
import { openMemoryDb, registerDisk } from '../../db';
import { upsertConfig } from '../../db/queries/config';
import { listWakeEvents } from '../../db/queries/events';
import { setPoolMonitored } from '../../db/queries/poolMonitoring';
import { EventStream } from '../../stream';
import type { Drive, IoCaptureRow, ProbeClient } from '../probe-client';
import { startPoller } from './index';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const base = Math.floor(Date.now() / 1_000) * 1_000 - 180_000;

function drive(name: string, state: string, ms?: number): Drive {
	return { device: `/dev/sd${name}`, pool: 'tank', model: 'WD', serial: `FICTITIOUS-${name}`, state, checked_at: ms };
}

type Frame = Drive[] | 'info failure' | 'drive failure' | 'diagnostic mode' | { monitored: boolean; drives: Drive[] };

async function replay(
	frames: Frame[],
	verify: (db: ReturnType<typeof openMemoryDb>, wakeEvents: unknown[], updates: unknown[]) => void,
	rows: IoCaptureRow[] = [],
	knownDrives: Drive[] = [],
	diskStats: ProbeClient['diskStats'] = async () => [],
	attributionWindowSeconds = '90',
) {
	const db = openMemoryDb();
	for (const { device, pool, serial, model, hdd_standby } of knownDrives)
		registerDisk(db, { device, pool, serial, model, spec_id: matchSpec(model).match, hdd_standby }, base / 1000 - 1);
	upsertConfig(db, { attribution_window_seconds: attributionWindowSeconds, poll_interval_seconds: '30' });
	const stream = new EventStream();
	const wakeEvents: unknown[] = [];
	const updates: unknown[] = [];
	stream.subscribe((type, event) => {
		if (type === 'wake-attribution') updates.push(event);
		if (type === 'wake') wakeEvents.push(event);
	});
	let ticks = 0;
	let frame: Frame;
	const probe = {
		health: async () => {},
		describe: () => 'power replay',
		info: async () => {
			frame = frames[Math.min(ticks++, frames.length - 1)]!;
			if (frame === 'info failure') throw new Error('probe unavailable');
			if (typeof frame === 'object' && 'monitored' in frame) {
				setPoolMonitored(db, 'tank', frame.monitored, Math.floor(Date.now() / 1_000));
			}
			return {
				platform: { state: 'disabled' },
				compat: frame === 'diagnostic mode' ? { ok: false } : undefined,
				capture: rows.length ? { state: 'active' } : undefined,
			};
		},
		drives: async () => {
			if (typeof frame === 'object' && 'monitored' in frame) return frame.drives;
			if (!Array.isArray(frame)) throw new Error('power poll unavailable');
			return frame;
		},
		diagnostics: async () => ({ checks: [] }),
		pools: async () => [],
		diskStats,
		zfsActivity: async () => [],
		zfsSnapshots: async () => [],
		journalEntries: async () => [],
		ioDrain: async () => ({ rows: [], from_ms: base, through_ms: base, next_seq: 0, dropped: 0, gaps: [] }),
		ioQuery: async (from: number, to: number) => ({
			rows: rows.filter(row => row.first_ms >= from && row.last_ms <= to),
			from_ms: base,
			through_ms: base + 120_000,
			next_seq: rows.length,
			dropped: 0,
			gaps: [],
		}),
	} as unknown as ProbeClient;
	const poller = startPoller({ db, probe, stream, tickSecondsForTest: 0.02, log: silent });
	try {
		await poller.started;
		const deadline = performance.now() + 2_000;
		while (ticks <= frames.length && performance.now() < deadline) await Bun.sleep(5);
		expect(ticks).toBeGreaterThan(frames.length);
		verify(db, wakeEvents, updates);
	} finally {
		await poller.stop();
		db.close();
	}
}

test('members that confirm one poll late join the pool wake without adding an event', async () => {
	const firstAwake = base + 31_100;
	const recovered = base + 66_300;
	await replay(
		[
			['a', 'b', 'c', 'd'].map(name => drive(name, 'STANDBY', base + 250)),
			[drive('a', 'ACTIVE', firstAwake), ...['b', 'c', 'd'].map(name => drive(name, 'UNREADABLE'))],
			[
				drive('a', 'ACTIVE', recovered),
				drive('b', 'ACTIVE', recovered),
				drive('c', 'IDLE_A', recovered),
				drive('d', 'UNREADABLE'),
			],
			['a', 'b', 'c', 'd'].map(name => drive(name, 'ACTIVE', base + 96_500)),
		],
		(db, events, updates) => {
			const wakes = listWakeEvents(db, {});
			expect(wakes).toHaveLength(1);
			expect(wakes[0]).toMatchObject({
				woken_at: Math.floor(firstAwake / 1_000),
				disks: [{ device: '/dev/sda' }, { device: '/dev/sdb' }, { device: '/dev/sdc' }],
			});
			expect(events).toHaveLength(1);
			expect(updates).toMatchObject([
				{ joined_disk_ids: [2, 3], disks: [{ disk_id: 1 }, { disk_id: 2 }, { disk_id: 3 }] },
			]);
			expect(db.query("SELECT checked_at FROM disk_states WHERE raw_state = 'UNREADABLE'").all()).toEqual([
				{ checked_at: null },
				{ checked_at: null },
				{ checked_at: null },
			]);
		},
	);
});

test('a member recovering beside a waking peer contributes its earlier standby to attribution', async () => {
	const readerAt = base + 27_200;
	const awakeAt = base + 60_550;
	await replay(
		[
			[drive('a', 'STANDBY', base + 220), drive('b', 'STANDBY', base + 220)],
			[drive('a', 'UNREADABLE'), drive('b', 'STANDBY', base + 30_550)],
			[drive('a', 'IDLE_A', awakeAt), drive('b', 'IDLE_A', awakeAt + 20)],
		],
		(db, events) => {
			const wakes = listWakeEvents(db, {});
			expect(wakes).toHaveLength(1);
			expect(wakes[0]).toMatchObject({
				woken_at: Math.floor(awakeAt / 1_000),
				waker_process: 'fictional-reader',
				attribution_status: 'confirmed',
				disks: [{ device: '/dev/sda' }, { device: '/dev/sdb' }],
			});
			expect(events).toHaveLength(1);
		},
		[
			{
				kind: 'disk_read',
				pool: 'tank',
				first_ms: readerAt,
				last_ms: readerAt,
				proc: { pid: 101, start: '1001', comm: 'fictional-reader' },
			},
			{
				kind: 'disk_read',
				pool: 'tank',
				first_ms: readerAt + 11_000,
				last_ms: readerAt + 11_000,
				proc: { pid: 7, start: '1', comm: 'z_rd_int', kernel_thread: true },
			},
		],
	);
});

test('a lone drive wakes at its first dated awake check after one unreadable poll', async () => {
	const awakeAt = base + 60_900;
	await replay(
		[[drive('a', 'STANDBY', base)], [drive('a', 'UNREADABLE')], [drive('a', 'ACTIVE', awakeAt)]],
		(db, events) => {
			const wakes = listWakeEvents(db, {});
			expect(wakes).toHaveLength(1);
			expect(wakes[0]).toMatchObject({ woken_at: Math.floor(awakeAt / 1_000), disks: [{ device: '/dev/sda' }] });
			expect(events).toHaveLength(1);
		},
	);
});

test('a recovered member whose standby was later than an older pool wake gets its own wake', async () => {
	await replay(
		[
			[drive('a', 'STANDBY', base), drive('b', 'STANDBY', base)],
			[drive('a', 'ACTIVE', base + 30_300), drive('b', 'STANDBY', base + 32_000)],
			[drive('a', 'ACTIVE', base + 60_300), drive('b', 'UNREADABLE')],
			[drive('a', 'ACTIVE', base + 90_300), drive('b', 'ACTIVE', base + 90_300)],
		],
		(db, events) => {
			expect(listWakeEvents(db, {})).toMatchObject([
				{ woken_at: base / 1_000 + 90, disks: [{ device: '/dev/sdb' }] },
				{ woken_at: base / 1_000 + 30, disks: [{ device: '/dev/sda' }] },
			]);
			expect(events).toHaveLength(2);
		},
	);
});

for (const failure of ['info failure', 'drive failure'] as const) {
	test(`a lone drive wakes at its first dated awake check after one ${failure}`, async () => {
		const readerAt = base + 33_000;
		const awakeAt = base + 60_200;
		await replay(
			[[drive('a', 'STANDBY', base + 200)], failure, [drive('a', 'ACTIVE', awakeAt)]],
			(db, events) => {
				const wakes = listWakeEvents(db, {});
				expect(wakes).toHaveLength(1);
				expect(wakes[0]).toMatchObject({
					woken_at: Math.floor(awakeAt / 1_000),
					waker_process: 'fictional-reader',
					disks: [{ device: '/dev/sda' }],
				});
				expect(events).toHaveLength(1);
			},
			[
				{
					kind: 'disk_read',
					pool: 'tank',
					first_ms: readerAt,
					last_ms: readerAt,
					proc: { pid: 101, start: '1001', comm: 'fictional-reader' },
				},
			],
		);
	});
}

test('a member recovering from a failed request joins the wake its peer started', async () => {
	const firstAwake = base + 31_100;
	await replay(
		[
			[drive('a', 'STANDBY', base + 250), drive('b', 'STANDBY', base + 250)],
			[drive('a', 'ACTIVE', firstAwake), drive('b', 'STANDBY', base + 30_250)],
			'drive failure',
			[drive('a', 'ACTIVE', base + 90_300), drive('b', 'ACTIVE', base + 90_300)],
		],
		(db, events, updates) => {
			expect(listWakeEvents(db, {})).toMatchObject([
				{ woken_at: Math.floor(firstAwake / 1_000), disks: [{ device: '/dev/sda' }, { device: '/dev/sdb' }] },
			]);
			expect(events).toHaveLength(1);
			expect(updates).toMatchObject([{ joined_disk_ids: [2] }]);
		},
	);
});

const asleep = drive('a', 'STANDBY', base + 200);
const nextAwake = drive('a', 'ACTIVE', base + 60_200);
// Two 30s intervals plus the 60s allowance for the missed tick end at base + 120_200.
const lateAwake = drive('a', 'ACTIVE', base + 120_201);
const unreadable = drive('a', 'UNREADABLE');
const awake = drive('a', 'ACTIVE', base + 90_200);

const cold = (d: Drive) => ({ ...d, serial: '' });
const coldRecovery = [[cold(asleep)], [cold(unreadable)], [cold(nextAwake)]];

test('a late serial cannot move an earlier wake onto a later pool event', async () => {
	const first = drive('a', 'ACTIVE', base + 30_200);
	await replay(
		[
			[asleep, drive('b', 'STANDBY', base)],
			[cold(first), drive('b', 'STANDBY', base + 32_000)],
			[cold(nextAwake), drive('b', 'ACTIVE', base + 60_300)],
			[awake, drive('b', 'ACTIVE', base + 90_300)],
		],
		(db, events) => {
			expect(listWakeEvents(db, {})).toMatchObject([
				{ woken_at: base / 1000 + 60, disks: [{ device: '/dev/sdb' }] },
				{ woken_at: base / 1000 + 30, disks: [{ device: '/dev/sda' }] },
			]);
			expect(events).toHaveLength(2);
		},
	);
});

test('two awake checks awaiting the same serial keep the first wake time', async () => {
	await replay([[asleep], [cold(drive('a', 'ACTIVE', base + 30_200))], [cold(nextAwake)], [awake]], (db, events) => {
		expect(listWakeEvents(db, {})).toMatchObject([{ woken_at: base / 1000 + 30, disks: [{ disk_id: 1 }] }]);
		expect(events).toHaveLength(1);
	});
});

test('a cold identity cache delays confirmation without moving the wake or duplicating transitions', async () => {
	await replay(
		[...coldRecovery, [awake]],
		(db, events) => {
			expect(listWakeEvents(db, {})).toMatchObject([{ woken_at: base / 1000 + 60, disks: [{ disk_id: 1 }] }]);
			expect(events).toHaveLength(1);
			expect(db.query("SELECT checked_at FROM disk_states WHERE raw_state = 'ACTIVE'").all()).toEqual([
				{ checked_at: nextAwake.checked_at },
			]);
		},
		[],
		[asleep],
	);
});

test('a late serial after a restart restores the missing member to the original wake', async () => {
	const peer = drive('b', 'STANDBY', base);
	const up = (seconds: number) => drive('b', 'ACTIVE', base + seconds * 1000);
	await replay(
		[
			[cold(asleep), cold(peer)],
			[cold(unreadable), cold(up(30))],
			[cold(nextAwake), up(60)],
			[awake, up(90)],
		],
		(db, events, updates) => {
			expect(listWakeEvents(db, {})).toMatchObject([
				{ woken_at: base / 1000 + 30, disks: [{ disk_id: 1 }, { disk_id: 2 }] },
			]);
			expect(events).toHaveLength(1);
			expect(updates).toMatchObject([{ joined_disk_ids: [1] }]);
		},
		[],
		[asleep, peer],
	);
});

// A drive smartctl has not read, as the probe sends it: only TrueNAS names it (#618).
const unidentified = (d: Drive): Drive => ({ ...d, model: '', serial: '', platform_serial: d.serial });
const at = (d: Drive, device: string): Drive => ({ ...d, device: `/dev/sd${device}` });
const history = (db: ReturnType<typeof openMemoryDb>) =>
	db
		.query(
			`SELECT d.serial, GROUP_CONCAT(s.raw_state, ' ' ORDER BY s.id) AS states
       FROM disks d LEFT JOIN disk_states s ON s.disk_id = d.id GROUP BY d.id ORDER BY d.serial`,
		)
		.all();
const openMembers = (db: ReturnType<typeof openMemoryDb>) =>
	db
		.query(
			`SELECT d.serial, m.pool, m.device FROM pool_memberships m JOIN disks d ON d.id = m.disk_id
       WHERE m.left_at IS NULL ORDER BY d.serial`,
		)
		.all();

test('drives whose names moved across a reboot keep their own first reading, pool and standby setting', async () => {
	const a = { ...drive('a', 'ACTIVE', base), hdd_standby: '60' };
	const b = { ...drive('b', 'IDLE_A', base), pool: 'pool2', hdd_standby: '30' };
	const later = { checked_at: base + 30_000 };
	await replay(
		[
			[at(unidentified(b), 'a'), at(unidentified(a), 'b')],
			[at(unidentified({ ...b, ...later }), 'a'), at({ ...a, ...later }, 'b')],
		],
		db => {
			expect(history(db)).toEqual([
				{ serial: 'FICTITIOUS-a', states: 'ACTIVE' },
				{ serial: 'FICTITIOUS-b', states: 'IDLE_A' },
			]);
			expect(openMembers(db)).toEqual([
				{ serial: 'FICTITIOUS-a', pool: 'tank', device: '/dev/sdb' },
				{ serial: 'FICTITIOUS-b', pool: 'pool2', device: '/dev/sda' },
			]);
			expect(db.query('SELECT label FROM change_markers').all()).toEqual([]);
		},
		[],
		[a, b],
	);
});

test('a drive resting out of smartctl reach after a reboot keeps its sleep and its wake', async () => {
	const a = (state: string, seconds: number) => at(drive('a', state, base + seconds * 1000), 'b');
	const b = (state: string, seconds: number) => at(drive('b', state, base + seconds * 1000), 'a');
	await replay(
		[
			[unidentified(b('IDLE_A', 0)), unidentified(a('IDLE_B', 0))],
			[unidentified(b('IDLE_A', 30)), unidentified(a('STANDBY', 30))],
			[unidentified(b('IDLE_A', 60)), unidentified(at(drive('a', 'UNREADABLE'), 'b'))],
			[unidentified(b('IDLE_A', 90)), unidentified(a('IDLE_A', 90))],
			[unidentified(b('IDLE_A', 120)), unidentified(a('ACTIVE', 120))],
			[unidentified(b('IDLE_A', 150)), a('ACTIVE', 150)],
		],
		db => {
			expect(history(db)).toEqual([
				{ serial: 'FICTITIOUS-a', states: 'IDLE_B STANDBY UNREADABLE IDLE_A ACTIVE' },
				{ serial: 'FICTITIOUS-b', states: 'IDLE_A' },
			]);
			expect(listWakeEvents(db, {})).toMatchObject([{ woken_at: base / 1000 + 90, disks: [{ disk_id: 1 }] }]);
		},
		[],
		[drive('a', 'IDLE_A'), drive('b', 'IDLE_A')],
	);
});

// The generic and Ultrastar profiles both classify Standby Y as low power. Only spec_id distinguishes them here.
const ultrastar = (state: string, seconds: number): Drive => ({
	...drive('a', state, base + seconds * 1000),
	model: 'WDC WUH721414ALE6L4',
});
for (const [label, frames, tiers] of [
	['until smartctl reads it', [], ['low_power']],
	['once smartctl reads it', [[ultrastar('ACTIVE', 30)]], ['low_power', 'spinning']],
] as [string, Frame[], string[]][]) {
	test('a known drive resting in Standby Y after a restart keeps its own profile ' + label, async () => {
		await replay(
			[[unidentified(ultrastar('STANDBY_Y', 0))], ...frames],
			db =>
				expect({
					tiers: db.query('SELECT tier FROM disk_states ORDER BY id').values().flat(),
					wakes: listWakeEvents(db, {}).length,
					specs: db.query('SELECT spec_id FROM disks').values().flat(),
				}).toEqual({ tiers, wakes: 0, specs: [matchSpec('WDC WUH721414ALE6L4').match] }),
			[],
			[ultrastar('ACTIVE', 0)],
		);
	});
}

test('an unidentified occupant does not change the known drive or publish an unconfirmed state', async () => {
	await replay(
		[[cold({ ...ultrastar('STANDBY_Y', 0), model: '', hdd_standby: '10' })]],
		db => {
			expect(history(db)).toEqual([{ serial: 'FICTITIOUS-a', states: null }]);
			expect(db.query('SELECT spec_id, last_seen_at, hdd_standby FROM disks').all()).toEqual([
				{ spec_id: matchSpec(ultrastar('ACTIVE', 0).model).match, last_seen_at: base / 1000 - 1, hdd_standby: '60' },
			]);
			expect(db.query('SELECT * FROM change_markers').all()).toEqual([]);
		},
		[],
		[{ ...ultrastar('ACTIVE', 0), hdd_standby: '60' }],
	);
});

test('a drive without any known serial still records by path', async () => {
	await replay([[cold(asleep)], [cold(awake)]], db => {
		expect(history(db)).toEqual([{ serial: null, states: 'STANDBY ACTIVE' }]);
		expect(listWakeEvents(db, {})).toMatchObject([{ disks: [{ disk_id: 1 }] }]);
	});
});

test('a temporarily unread serial keeps the original reading and wake time when it returns', async () => {
	await replay([[asleep], [cold(nextAwake)], [awake]], db => {
		expect(history(db)).toEqual([{ serial: asleep.serial, states: 'STANDBY ACTIVE' }]);
		expect(db.query("SELECT checked_at FROM disk_states WHERE raw_state='ACTIVE'").all()).toEqual([
			{ checked_at: nextAwake.checked_at },
		]);
		expect(listWakeEvents(db, {})).toMatchObject([{ woken_at: base / 1000 + 60, disks: [{ disk_id: 1 }] }]);
	});
});

test('a disk reported elsewhere cannot confirm an unidentified reading on its old path', async () => {
	await replay(
		[[asleep], [cold(drive('a', 'IDLE_A', base + 30_000)), at(drive('a', 'STANDBY', base + 30_000), 'b')], [nextAwake]],
		db => {
			expect(db.query("SELECT 1 FROM disk_states WHERE raw_state = 'IDLE_A'").all()).toEqual([]);
			expect(listWakeEvents(db, {})).toEqual([]);
			expect(openMembers(db)).toEqual([{ serial: asleep.serial, pool: 'tank', device: asleep.device }]);
		},
	);
});

test('a known disk recovers the minutes a peer recorded while its serial was unavailable', async () => {
	const peer = drive('b', 'ACTIVE', base);
	const stats: ProbeClient['diskStats'] = async (at, window) =>
		['sda', 'sdb'].map(device => ({
			device,
			from: new Date((at - window) * 1000).toISOString(),
			to: new Date((at + window) * 1000).toISOString(),
			delta: {
				reads_completed: 1,
				sectors_read: 8,
				writes_completed: 0,
				sectors_written: 0,
				io_ticks: 1,
				reset: false,
			},
		}));
	await replay(
		[
			[cold(asleep), peer],
			[nextAwake, peer],
		],
		db => {
			const first = Math.ceil((base / 1000 - 1) / 60) * 60;
			expect(
				db.query('SELECT disk_id, MIN(bucket_start) AS first FROM platter_io GROUP BY disk_id ORDER BY disk_id').all(),
			).toEqual([
				{ disk_id: 1, first },
				{ disk_id: 2, first },
			]);
		},
		[],
		[asleep, peer],
		stats,
	);
});

test('a new drive is one row before and after smartctl names it', async () => {
	await replay([[unidentified(drive('a', 'ACTIVE', base))], [drive('a', 'ACTIVE', base + 30_000)]], db => {
		expect(history(db)).toEqual([{ serial: 'FICTITIOUS-a', states: 'ACTIVE' }]);
		expect(db.query('SELECT model FROM disks').all()).toEqual([{ model: 'WD' }]);
	});
});

test('drives that trade bays while resting each get the state read under their new name', async () => {
	const a = (state: string, seconds: number) => drive('a', state, base + seconds * 1000);
	const b = (state: string, seconds: number) => drive('b', state, base + seconds * 1000);
	await replay(
		[
			[a('IDLE_A', 0), b('STANDBY', 0)],
			// TrueNAS' table still has the old names: each reading goes to the other drive.
			[a('STANDBY', 30), b('IDLE_A', 30)],
			[unidentified(at(b('STANDBY', 60), 'a')), unidentified(at(a('IDLE_A', 60), 'b'))],
		],
		db =>
			expect(history(db)).toEqual([
				{ serial: 'FICTITIOUS-a', states: 'IDLE_A STANDBY IDLE_A' },
				{ serial: 'FICTITIOUS-b', states: 'STANDBY IDLE_A STANDBY' },
			]),
	);
});

test('a stale TrueNAS serial that smartctl read on another drive credits nothing', async () => {
	const a = (state: string, seconds: number) => drive('a', state, base + seconds * 1000);
	const b = (state: string, seconds: number) => at(drive('b', state, base + seconds * 1000), 'a');
	const stale = (state: string, seconds: number) => unidentified(drive('b', state, base + seconds * 1000));
	await replay(
		[
			[b('ACTIVE', 0), stale('IDLE_A', 0)],
			[b('ACTIVE', 30), stale('STANDBY', 30)],
			[b('ACTIVE', 60), unidentified(at(a('STANDBY', 60), 'b'))],
		],
		db => {
			expect(history(db)).toEqual([
				{ serial: 'FICTITIOUS-a', states: 'STANDBY' },
				{ serial: 'FICTITIOUS-b', states: 'ACTIVE' },
			]);
			expect(db.query('SELECT COUNT(*) AS n FROM pool_memberships').get()).toEqual({ n: 4 });
		},
		[],
		[drive('a', 'IDLE_A'), drive('b', 'IDLE_A')],
	);
});

test('a TrueNAS serial smartctl spells differently never stops the pool', async () => {
	const seen = drive('a', 'ACTIVE', base + 30_000);
	await replay([[{ ...unidentified(seen), platform_serial: 'FICTITIOUS_a' }], [seen], [asleep]], db => {
		expect(db.query("SELECT 1 FROM alerts WHERE rule = 'topology_change'").all()).toEqual([]);
		expect(openMembers(db)).toEqual([{ serial: 'FICTITIOUS-a', pool: 'tank', device: '/dev/sda' }]);
	});
});

for (const [label, after] of [
	['changed serial', [[{ ...awake, serial: 'OTHER' }]]],
	['changed pool', [[{ ...awake, pool: 'elsewhere' }]]],
	['no check time', [[{ ...awake, checked_at: undefined }]]],
	['repeated check', [[nextAwake]]],
	['second missing serial', [[cold(awake)], [drive('a', 'ACTIVE', base + 110_000)]]],
	['lost poll', ['info failure', [awake]]],
	['second unreadable check', [[unreadable], [awake]]],
	['expired check', [[lateAwake]]],
] as [string, Frame[]][]) {
	test('pending identity is discarded after ' + label, async () => {
		await replay(
			[...coldRecovery, ...after],
			(db, events) => {
				expect(listWakeEvents(db, {})).toHaveLength(0);
				expect(events).toHaveLength(0);
			},
			[],
			[asleep],
		);
	});
}

const noWake: { name: string; frames: Frame[] }[] = [
	{ name: 'undated standby', frames: [[drive('a', 'STANDBY')], [unreadable], [awake]] },
	{ name: 'undated recovery', frames: [[asleep], [unreadable], [drive('a', 'ACTIVE')]] },
	{ name: 'an awake timestamp older than standby', frames: [[asleep], [unreadable], [{ ...awake, checked_at: base }]] },
	{ name: 'a drive that was already spinning', frames: [[{ ...awake, checked_at: base }], [unreadable], [awake]] },
	{ name: 'two unreadable polls', frames: [[asleep], [unreadable], [unreadable], [awake]] },
	{ name: 'unknown power', frames: [[asleep], [drive('a', 'UNKNOWN 0x7f')], [awake]] },
	{ name: 'unsupported power', frames: [[asleep], [drive('a', 'UNSUPPORTED')], [awake]] },
	{ name: 'a missing disk', frames: [[asleep], [unreadable], [], [awake]] },
	{ name: 'a changed pool', frames: [[asleep], [unreadable], [{ ...awake, pool: 'pool2' }]] },
	{ name: 'a replacement', frames: [[asleep], [unreadable], [{ ...awake, serial: 'FICTITIOUS-NEW' }]] },
	{ name: 'unverified identity on recovery', frames: [[asleep], [unreadable], [{ ...awake, serial: '' }]] },
	{ name: 'a probe info failure', frames: [[asleep], [unreadable], 'info failure', [awake]] },
	{ name: 'a probe drive failure', frames: [[asleep], [unreadable], 'drive failure', [awake]] },
	{ name: 'an unreadable poll past the poll cadence', frames: [[asleep], [unreadable], [lateAwake]] },
	{ name: 'a failed request past the poll cadence', frames: [[asleep], 'drive failure', [lateAwake]] },
	{ name: 'two failed requests', frames: [[asleep], 'info failure', 'drive failure', [nextAwake]] },
	{ name: 'a failed request then an unreadable poll', frames: [[asleep], 'info failure', [unreadable], [nextAwake]] },
	{
		name: 'a failed request then diagnostic mode',
		frames: [[asleep], 'drive failure', 'diagnostic mode', [nextAwake]],
	},
	{ name: 'a failed request then a missing disk', frames: [[asleep], 'info failure', [], [nextAwake]] },
	{
		name: 'a failed request then a changed pool',
		frames: [[asleep], 'info failure', [{ ...nextAwake, pool: 'pool2' }]],
	},
	{
		name: 'a failed request then a replacement',
		frames: [[asleep], 'drive failure', [{ ...nextAwake, serial: 'FICTITIOUS-NEW' }]],
	},
	{ name: 'a failed request then an undated recovery', frames: [[asleep], 'info failure', [drive('a', 'ACTIVE')]] },
	{ name: 'a failed request after an undated standby', frames: [[drive('a', 'STANDBY')], 'info failure', [nextAwake]] },
	{
		name: 'a failed request then a disabled pool',
		frames: [
			[asleep],
			'info failure',
			{ monitored: false, drives: [nextAwake] },
			{ monitored: true, drives: [{ ...nextAwake, checked_at: base + 90_200 }] },
		],
	},
	{ name: 'diagnostic mode', frames: [[asleep], [unreadable], 'diagnostic mode', [awake]] },
	{ name: 'recovery into standby', frames: [[asleep], [unreadable], [{ ...asleep, checked_at: base + 60_200 }]] },
];

test.each(noWake)('records no wake across $name', async ({ frames }) => {
	await replay(frames, (db, events) => {
		expect(listWakeEvents(db, {})).toEqual([]);
		expect(events).toEqual([]);
	});
});

for (const gap of ['drive failure', 'unreadable'] as const) {
	test('a replacement does not interrupt another member waking after ' + gap, async () => {
		await replay(
			[
				[asleep, drive('b', 'ACTIVE', base)],
				gap === 'drive failure' ? gap : [unreadable, drive('b', 'ACTIVE', base + 30_200)],
				[nextAwake, { ...drive('b', 'ACTIVE', base + 60_200), serial: 'FICTITIOUS-NEW' }],
			],
			(db, events) => {
				expect(listWakeEvents(db, {})).toMatchObject([{ disks: [{ disk_id: 1 }] }]);
				expect(events).toHaveLength(1);
				expect(history(db)).toContainEqual({ serial: 'FICTITIOUS-NEW', states: 'ACTIVE' });
			},
		);
	});
}

for (const scenario of ['replacement', 'late serial', 'trade', 'move'] as const) {
	test(`live ${scenario} keeps states, wakes and pending platter minutes on the right disk`, async () => {
		const join = (Math.floor(Date.now() / 60_000) - 4) * 60;
		const reading = (id: string, path: string, state: string, dt: number) =>
			at(drive(id, state, (join + dt) * 1000), path);
		const peer = (state: string, dt: number) => reading('c', 'c', state, dt);
		const trading = scenario === 'trade';
		const replacing = scenario === 'replacement' || scenario === 'late serial';
		const moved = (state: string, dt: number) => {
			if (replacing) return [reading('x', 'a', state, dt)];
			const a = reading('a', 'b', state, dt);
			return trading ? [reading('b', 'a', state, dt), a] : [a];
		};
		const before = [reading('a', 'a', 'STANDBY', -120), peer('STANDBY', -120)];
		if (trading) before.push(reading('b', 'b', 'ACTIVE', -120));
		const frames = [before];
		if (scenario === 'late serial') {
			frames.push([cold(reading('x', 'a', 'IDLE_A', -30)), peer('STANDBY', -30)]);
		}
		const delay = frames.length;
		frames.push(
			[...moved('ACTIVE', 0), peer('ACTIVE', 0)],
			[...moved('STANDBY', 30), peer('STANDBY', 30)],
			[...moved('ACTIVE', 90), peer('STANDBY', 90)],
		);

		let failures = 0;
		const stats: ProbeClient['diskStats'] = async (at, window, _signal, purpose) => {
			if (purpose && failures++ < delay) throw new Error('backlog');
			const from = !purpose && scenario === 'late serial' ? join - 1 : at - window;
			return ['sda', 'sdb', 'sdc'].map((device, i) => ({
				device,
				from: new Date(from * 1000).toISOString(),
				to: new Date((at + window) * 1000).toISOString(),
				delta: {
					reads_completed: i + 1,
					sectors_read: 8,
					writes_completed: 0,
					sectors_written: 0,
					io_ticks: 1,
					reset: false,
				},
			}));
		};
		await replay(
			frames,
			db => {
				const owner = replacing ? 'FICTITIOUS-x' : 'FICTITIOUS-a';
				const reads = replacing ? 1 : 2;
				// Disappearance closes the dated observation on the old path with an undated copy.
				const initial = scenario === 'move' ? 'STANDBY STANDBY' : 'STANDBY';
				expect(history(db)).toEqual([
					{ serial: 'FICTITIOUS-a', states: replacing ? initial : `${initial} ACTIVE STANDBY ACTIVE` },
					...(trading ? [{ serial: 'FICTITIOUS-b', states: 'ACTIVE ACTIVE STANDBY ACTIVE' }] : []),
					{ serial: 'FICTITIOUS-c', states: 'STANDBY ACTIVE STANDBY' },
					...(replacing ? [{ serial: owner, states: 'ACTIVE STANDBY ACTIVE' }] : []),
				]);
				expect(
					db
						.query(`SELECT d.serial, e.woken_at, w.io_reads FROM wake_event_disks w
				JOIN disks d ON d.id = w.disk_id JOIN wake_events e ON e.id = w.wake_event_id
				ORDER BY e.woken_at, d.serial`)
						.all(),
				).toEqual([
					{ serial: 'FICTITIOUS-c', woken_at: join, io_reads: 3 },
					{ serial: owner, woken_at: join + 90, io_reads: scenario === 'late serial' ? null : reads },
					...(trading ? [{ serial: 'FICTITIOUS-b', woken_at: join + 90, io_reads: 1 }] : []),
				]);
				expect(
					db
						.query(`SELECT d.serial, MIN(bucket_start) AS first, MIN(reads) AS reads
				FROM platter_io p JOIN disks d ON d.id = p.disk_id GROUP BY d.serial ORDER BY first, d.serial`)
						.all(),
				).toEqual([
					{ serial: 'FICTITIOUS-c', first: join - 120, reads: 3 },
					{ serial: owner, first: join, reads },
					...(trading ? [{ serial: 'FICTITIOUS-b', first: join, reads: 1 }] : []),
				]);
				expect(db.query("SELECT 1 FROM alerts WHERE rule = 'topology_change'").all()).toEqual([]);
			},
			[],
			[],
			stats,
		);
	});
}

test('separate a replayed wake from a live wake in the same poll', async () => {
	await replay(
		[
			[asleep, drive('b', 'STANDBY', base)],
			[cold(drive('a', 'ACTIVE', base + 30_200)), drive('b', 'STANDBY', base + 32_000)],
			[nextAwake, drive('b', 'ACTIVE', base + 60_300)],
		],
		db => {
			expect(listWakeEvents(db, {})).toMatchObject([
				{ woken_at: base / 1000 + 60, disks: [{ device: '/dev/sdb' }] },
				{ woken_at: base / 1000 + 30, disks: [{ device: '/dev/sda' }] },
			]);
		},
	);
});

test('overlapping live and replayed checks still describe one wake regardless of drive order', async () => {
	await replay(
		[
			[drive('b', 'STANDBY', base), asleep],
			[drive('b', 'STANDBY', base + 29_000), cold(drive('a', 'ACTIVE', base + 30_200))],
			[drive('b', 'ACTIVE', base + 60_300), nextAwake],
		],
		(db, events) => {
			expect(listWakeEvents(db, {})).toMatchObject([{ woken_at: base / 1000 + 30 }]);
			expect(db.query('SELECT count(*) FROM wake_event_disks').values()).toEqual([[2]]);
			expect(events).toHaveLength(1);
		},
	);
});

test('delayed wake excludes unrelated reads from the confirmation tick', async () => {
	const confirmedAt = Math.floor(Date.now() / 1000) - 1;
	const time = (s: number) => (confirmedAt + s) * 1000;
	const laterReadAt = confirmedAt - 10;
	await replay(
		[
			[drive('a', 'STANDBY', time(-90))],
			[cold(drive('a', 'ACTIVE', time(-60)))],
			[cold(drive('a', 'ACTIVE', time(-30)))],
			[drive('a', 'ACTIVE', time(0))],
		],
		db => {
			const sample = db
				.query(
					'SELECT e.woken_at, w.io_sampled, w.io_reads FROM wake_event_disks w JOIN wake_events e ON e.id = w.wake_event_id',
				)
				.get();
			expect(sample).toEqual({ woken_at: confirmedAt - 60, io_sampled: 1, io_reads: 0 });
		},
		[],
		[],
		async (at, window, _signal, purpose) => {
			if (purpose) return [];
			const reads = at - window <= laterReadAt && laterReadAt <= at + window ? 7 : 0;
			return [
				{
					device: 'sda',
					from: new Date((at - window) * 1000).toISOString(),
					to: new Date((at + window) * 1000).toISOString(),
					delta: {
						reads_completed: reads,
						sectors_read: reads * 8,
						writes_completed: 0,
						sectors_written: 0,
						io_ticks: 0,
						reset: false,
					},
				},
			];
		},
		'30',
	);
});

test('retain a completed wake when the serial is first confirmed in standby', async () => {
	const firstAwake = base + 30_200;
	await replay([[asleep], [cold(drive('a', 'ACTIVE', firstAwake))], [drive('a', 'STANDBY', base + 60_200)]], db => {
		expect(history(db)).toEqual([{ serial: asleep.serial, states: 'STANDBY ACTIVE STANDBY' }]);
		expect(listWakeEvents(db, {})).toMatchObject([{ woken_at: Math.floor(firstAwake / 1000) }]);
	});
});

test('a later event does not hide the earlier eligible co-wake', async () => {
	await replay(
		[
			[asleep, drive('b', 'STANDBY', base), drive('c', 'STANDBY', base)],
			[drive('a', 'STANDBY', base + 29_000), drive('b', 'ACTIVE', base + 30_000), drive('c', 'STANDBY', base + 32_000)],
			[cold(nextAwake), drive('b', 'ACTIVE', base + 60_000), drive('c', 'UNREADABLE')],
			[cold(awake), drive('b', 'ACTIVE', base + 90_000), drive('c', 'ACTIVE', base + 90_000)],
			[
				drive('a', 'ACTIVE', base + 120_000),
				drive('b', 'ACTIVE', base + 120_000),
				drive('c', 'ACTIVE', base + 120_000),
			],
		],
		db => {
			expect(listWakeEvents(db, {})).toMatchObject([
				{ woken_at: base / 1000 + 90, disks: [{ device: '/dev/sdc' }] },
				{ woken_at: base / 1000 + 30, disks: [{ device: '/dev/sda' }, { device: '/dev/sdb' }] },
			]);
		},
	);
});
