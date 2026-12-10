import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, openMemoryDb, registerDisk } from '../../db';
import { importDatabase } from '../../db/maintenance';
import { listAttributions, listWakeEvents } from '../../db/queries/events';
import { EventStream } from '../../stream';
import type { Drive, IoCaptureRow, ProbeClient, ProbeInfo, TxgSyncStamp } from '../probe-client';
import { startPoller } from './index';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const wait = async (until: () => boolean) => {
	const deadline = performance.now() + 2_000;
	while (!until() && performance.now() < deadline) await Bun.sleep(5);
	expect(until()).toBe(true);
};

function replay(
	backend: ProbeInfo['capture'],
	checked: boolean,
	mode: 'immediate' | 'drain' | 'kstat' | 'idle' | 'missing' = 'immediate',
	beforeQuery?: (call: number) => Promise<void>,
) {
	const db = openMemoryDb();
	const stream = new EventStream();
	const events: { type: string; data: unknown }[] = [];
	stream.subscribe((type, data) => events.push({ type, data }));
	const base = Math.floor(Date.now() / 1_000) * 1_000 - 10_000;
	const calls = {
		query: [] as number[],
		legacy: 0,
		txgs: 0,
		outcomes: [] as [string, TxgSyncStamp[]][],
		drives: 0,
		ebpfDrains: 0,
		drainedSince: [] as number[],
	};
	const process = { pid: 71, start: '1002', comm: 'reader' };
	const rows: IoCaptureRow[] = [
		{
			kind: 'disk_read',
			pool: 'tank',
			first_ms: base + 1_100,
			last_ms: base + 1_120,
			proc: { ...process, comm: 'old-reader' },
		},
		{
			kind: 'disk_read',
			pool: 'pool2',
			first_ms: base + 2_500,
			last_ms: base + 2_500,
			proc: { ...process, comm: 'other-pool' },
		},
		{
			kind: 'activity',
			pool: 'tank',
			first_ms: base + 2_600,
			last_ms: base + 2_700,
			op: 'read',
			proc: { ...process, comm: 'cached' },
		},
		{
			kind: 'disk_read',
			pool: 'tank',
			first_ms: base + (mode === 'immediate' ? 2_300 : 3_050),
			last_ms: base + (mode === 'immediate' ? 2_350 : 3_100),
			proc: process,
		},
	];
	if (mode === 'kstat' || mode === 'idle')
		rows.push({
			kind: 'txg_sync',
			pool: 'tank',
			txg: 41,
			mono_us: 7_000_000,
			first_ms: base + 2_900,
			last_ms: base + 2_900,
		});
	const df = (n: number, device: string, stagger: number): Drive => ({
		device,
		pool: 'tank',
		model: 'WD',
		serial: device === '/dev/sda' ? 'FAKE-A' : 'FAKE-B',
		state: n < 3 ? 'STANDBY' : 'ACTIVE',
		checked_at: checked ? base + n * 1_000 + stagger : undefined,
	});
	const probe = {
		health: async () => {},
		describe: () => 'replay',
		info: async () => ({
			capture: backend,
			watch_paths: ['/mnt/tank'],
			mount_table: { '/mnt/tank': 'tank' },
			platform: { state: 'disabled' },
		}),
		drives: async () => {
			const n = ++calls.drives;
			if (mode === 'missing' && n === 4) return [df(n, '/dev/sdb', 400)];
			return [df(n, '/dev/sda', 200), df(n, '/dev/sdb', 400)];
		},
		pools: async () => [],
		zfsActivity: async () =>
			backend?.backend === 'ebpf' ? [{ pool: 'tank', kind: 'scrub', at: new Date(base + 3_000).toISOString() }] : [],
		zfsSnapshots: async () => [],
		zfsTxgs: async () => {
			calls.txgs++;
			return [];
		},
		zfsTxgOutcomes: async (pool: string, syncs: TxgSyncStamp[]) => {
			calls.outcomes.push([pool, syncs]);
			const answered = calls.outcomes.length > 1;
			const write = { pool, txg: 41, ndirty: 32, nwritten: 64, at: new Date(base + 3_000).toISOString() };
			return {
				pool,
				written: mode === 'kstat' && answered ? [write] : [],
				idle: mode === 'idle' && answered ? [41] : [],
			};
		},
		journalEntries: async () => [],
		eventsDrain: async () => ({ events: [], next_seq: 0, dropped: 0 }),
		eventsQuery: async () => {
			calls.legacy++;
			return [{ process: 'fanotify-reader', pid: 10, path: '/mnt/tank/a', at: new Date().toISOString(), op: 'read' }];
		},
		ioQuery: async (_from: number, to: number) => {
			calls.query.push(to);
			await beforeQuery?.(calls.query.length);
			return {
				rows,
				from_ms: base,
				through_ms: mode === 'drain' && calls.query.length === 1 ? base + 3_150 : base + 5_000,
				next_seq: rows.length,
				dropped: 0,
				gaps: [],
			};
		},
		ioDrain: async (since: number) => {
			calls.ebpfDrains++;
			calls.drainedSince.push(since);
			return { rows: [], from_ms: base, through_ms: base, next_seq: calls.ebpfDrains, dropped: 0, gaps: [] };
		},
	} as unknown as ProbeClient;
	const poller = startPoller({ db, probe, stream, intervalOverrideSeconds: 0.03, log: silent });
	return { db, poller, events, base, calls, wake: () => listWakeEvents(db, {})[0] };
}

test('a drive that disappears closes its awake observation before reappearing', async () => {
	const fixture = replay({ backend: 'ebpf' }, true, 'missing');
	const checks = () =>
		fixture.db
			.query<{ checked_at: number | null }, []>(`
		SELECT checked_at FROM disk_states
		WHERE disk_id = (SELECT id FROM disks WHERE serial = 'FAKE-A') AND tier = 'spinning'
		ORDER BY recorded_at, id
	`)
			.all()
			.map(row => row.checked_at);
	try {
		await fixture.poller.started;
		await wait(() => checks().includes(fixture.base + 5_200));
		expect(checks()).toEqual([fixture.base + 3_200, null, fixture.base + 5_200]);
	} finally {
		await fixture.poller.stop();
		fixture.db.close();
	}
});

test('a replaced database restarts the continuous eBPF drain from the probe head', async () => {
	const fixture = replay({ backend: 'ebpf' }, true);
	fixture.db.run("UPDATE config SET value = '1' WHERE key = 'continuous_sample_interval_seconds'");
	const drained = fixture.calls.drainedSince;
	const waitLong = async (until: () => boolean) => {
		const deadline = performance.now() + 5_000;
		while (!until() && performance.now() < deadline) await Bun.sleep(5);
		expect(until()).toBe(true);
	};
	try {
		await fixture.poller.started;
		await waitLong(() => drained.some(since => since > 0));
		const renewedAt = drained.length;
		fixture.poller.renewSession();
		await waitLong(() => drained.length > renewedAt);
		expect(drained[renewedAt]).toBe(0);
	} finally {
		await fixture.poller.stop();
		fixture.db.close();
	}
}, 10_000);

test('the active backend refreshes standby bounds, groups siblings, and dates each power state', async () => {
	const fixture = replay({ backend: 'ebpf' }, true);
	try {
		await fixture.poller.started;
		await wait(() => fixture.events.some(e => e.type === 'wake'));
		expect(fixture.calls.query).toEqual([fixture.base + 3_200]);
		expect(fixture.calls.legacy).toBe(0);
		expect(fixture.calls.ebpfDrains).toBe(1);
		expect(fixture.wake()).toMatchObject({
			woken_at: (fixture.base + 3_000) / 1_000,
			waker_process: 'reader',
			attribution_source: 'disk_read',
			attribution_status: 'confirmed',
			disks: [{ device: '/dev/sda' }, { device: '/dev/sdb' }],
		});
		expect(listAttributions(fixture.db, 1)).toMatchObject([
			{ process_name: 'reader', is_primary: 1, identity_id: expect.any(Number) },
			{ process_name: 'ZFS scrub', is_primary: 0 },
		]);
	} finally {
		await fixture.poller.stop();
		fixture.db.close();
	}
});

for (const mode of ['drain', 'kstat', 'idle'] as const) {
	test(`retries a late ${mode} exactly once on the same wake`, async () => {
		const fixture = replay({ backend: 'ebpf' }, true, mode);
		try {
			await fixture.poller.started;
			await wait(() => fixture.events.some(e => e.type === 'wake'));
			expect(fixture.wake()).toMatchObject({ id: 1, waker_process: null, attribution_status: 'unavailable' });
			await wait(() => fixture.events.some(e => e.type === 'wake-attribution'));
			await wait(() => fixture.calls.drives >= 5);
			expect(fixture.calls.query).toHaveLength(2);
			expect(fixture.events.filter(e => e.type === 'wake')).toHaveLength(1);
			expect(fixture.wake()).toMatchObject({
				id: 1,
				attribution_status: 'confirmed',
				attribution_source: mode === 'kstat' ? 'txg' : 'disk_read',
			});
			if (mode === 'idle') expect(fixture.wake()).toMatchObject({ waker_process: 'reader' });
			// The write's only source is the outcomes lookup.
			expect(fixture.calls.txgs).toBe(0);
			const asked: [string, TxgSyncStamp[]] = ['tank', [{ txg: 41, mono_us: 7_000_000 }]];
			expect(fixture.calls.outcomes).toEqual(mode === 'drain' ? [] : [asked, asked]);
		} finally {
			await fixture.poller.stop();
			fixture.db.close();
		}
	});
}

test('a wake retry dequeued before a restore never updates the restored wake', async () => {
	let release = () => {};
	const held = new Promise<void>(resolve => {
		release = resolve;
	});
	const fixture = replay({ backend: 'ebpf' }, true, 'drain', async call => {
		if (call === 2) await held;
	});
	try {
		await fixture.poller.started;
		await wait(() => fixture.calls.query.length === 2);
		// The restored backup holds the same unavailable wake, id and timestamp alike.
		const restored = fixture.wake();
		expect(restored).toMatchObject({ id: 1, attribution_status: 'unavailable' });
		fixture.poller.renewSession();
		release();
		const drives = fixture.calls.drives;
		await wait(() => fixture.calls.drives >= drives + 3);
		expect(fixture.wake()).toEqual(restored);
		expect(fixture.events.filter(e => e.type === 'wake-attribution')).toEqual([]);
	} finally {
		release();
		await fixture.poller.stop();
		fixture.db.close();
	}
});

test('a wake detected before a restore is never written or announced against restored ids', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'spinwatch-wake-restore-'));
	const backup = join(dir, 'backup.db');
	const donor = openDb(backup);
	for (const [device, serial] of [
		['/dev/sdc', 'SERIAL123'],
		['/dev/sda', 'FAKE-A'],
		['/dev/sdb', 'FAKE-B'],
	] as const) {
		registerDisk(donor, { device, pool: 'tank', model: 'WD', serial });
	}
	donor.close();

	let release = () => {};
	const held = new Promise<void>(resolve => {
		release = resolve;
	});
	const fixture = replay({ backend: 'ebpf' }, true, 'immediate', async call => {
		if (call === 1) await held;
	});
	try {
		await fixture.poller.started;
		await wait(() => fixture.calls.query.length === 1);
		importDatabase(fixture.db, backup);
		fixture.poller.renewSession();
		expect(fixture.db.query("SELECT id FROM disks WHERE serial = 'SERIAL123'").get()).toEqual({ id: 1 });
		release();
		const drives = fixture.calls.drives;
		await wait(() => fixture.calls.drives >= drives + 3);
		expect(listWakeEvents(fixture.db, {})).toEqual([]);
		expect(fixture.events.filter(e => e.type === 'wake')).toEqual([]);
	} finally {
		release();
		await fixture.poller.stop();
		fixture.db.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

for (const backend of [undefined, { backend: 'fanotify' } as const, { backend: 'ebpf' } as const]) {
	test(`${backend?.backend ?? 'legacy'} handles missing checked_at through its own entry point`, async () => {
		const fixture = replay(backend, false);
		try {
			await fixture.poller.started;
			await wait(() => fixture.events.some(e => e.type === 'wake'));
			expect(fixture.calls.query).toHaveLength(0);
			if (backend?.backend === 'ebpf') {
				expect(fixture.wake()).toMatchObject({ waker_process: null, attribution_status: 'unavailable' });
				expect(fixture.calls.legacy).toBe(0);
			} else {
				expect(fixture.wake()).toMatchObject({ waker_process: 'fanotify-reader', attribution_source: 'file' });
				expect(fixture.calls.legacy).toBe(1);
			}
		} finally {
			await fixture.poller.stop();
			fixture.db.close();
		}
	});
}
