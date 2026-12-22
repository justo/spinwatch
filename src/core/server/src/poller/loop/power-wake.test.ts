import { expect, test } from 'bun:test';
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
) {
	const db = openMemoryDb();
	for (const { device, pool, serial } of knownDrives) registerDisk(db, { device, pool, serial }, base / 1000 - 1);
	upsertConfig(db, { attribution_window_seconds: '90', poll_interval_seconds: '30' });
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
		diskStats: async () => [],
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
	{
		name: 'a failed request then a replacement in the same pool',
		frames: [
			[asleep, drive('b', 'ACTIVE', base)],
			'drive failure',
			[nextAwake, { ...drive('b', 'ACTIVE', base + 60_200), serial: 'FICTITIOUS-NEW' }],
		],
	},
	{ name: 'diagnostic mode', frames: [[asleep], [unreadable], 'diagnostic mode', [awake]] },
	{ name: 'recovery into standby', frames: [[asleep], [unreadable], [{ ...asleep, checked_at: base + 60_200 }]] },
	{
		name: 'a replacement in the same pool',
		frames: [
			[asleep, drive('b', 'ACTIVE', base)],
			[unreadable, drive('b', 'ACTIVE', base + 30_200)],
			[awake, { ...drive('b', 'ACTIVE', base + 90_200), serial: 'FICTITIOUS-NEW' }],
		],
	},
];

test.each(noWake)('records no wake across $name', async ({ frames }) => {
	await replay(frames, (db, events) => {
		expect(listWakeEvents(db, {})).toEqual([]);
		expect(events).toEqual([]);
	});
});
