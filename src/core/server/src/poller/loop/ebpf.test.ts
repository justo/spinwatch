import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, openMemoryDb, registerDisk } from '../../db';
import { importDatabase } from '../../db/maintenance';
import { getCaptureCoverage, stampCaptureStatus } from '../../db/queries/captureCoverage';
import { setRequestedTracing } from '../../db/queries/enhancedTracing';
import { listAttributions, listWakeEvents } from '../../db/queries/events';
import { EventStream } from '../../stream';
import { stampProbeContact } from '../../db/queries/probeSensors';
import type { Drive, IoCaptureRow, ProbeClient, ProbeInfo, TxgSyncStamp } from '../probe-client';
import { startPoller } from './index';
import { LIKELY_WRITER_LOOKBACK_MS } from '../attribution/ebpf';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
type AttributionRow = { source: string; process_name: string; is_primary: number; relation: string | null };
const attributions = (db: ReturnType<typeof openMemoryDb>) => listAttributions(db, 1) as AttributionRow[];
const wait = async (until: () => boolean) => {
	const deadline = performance.now() + 2_000;
	while (!until() && performance.now() < deadline) await Bun.sleep(5);
	expect(until()).toBe(true);
};

function replay(
	capture: ProbeInfo['capture'] | ((infoCall: number) => ProbeInfo['capture']),
	checked: boolean,
	mode:
		| 'immediate'
		| 'drain'
		| 'kstat'
		| 'idle'
		| 'missing'
		| 'writers'
		| 'slow-writers'
		| 'legacy-writers' = 'immediate',
	beforeQuery?: (call: number) => Promise<void>,
	{
		zvols = false,
		setupDb,
		gapPool,
		peer,
		sampledReads,
	}: {
		zvols?: boolean;
		setupDb?: (db: ReturnType<typeof openMemoryDb>) => void;
		gapPool?: string;
		peer?: 'awake' | 'late';
		sampledReads?: number;
	} = {},
) {
	const db = openMemoryDb();
	setupDb?.(db);
	const settledFrom = mode === 'writers' ? 2 : mode === 'slow-writers' ? 3 : null;
	const writerReplay = settledFrom !== null || mode === 'legacy-writers';
	if (settledFrom !== null) setRequestedTracing(db, true);
	const stream = new EventStream();
	const events: { type: string; data: unknown }[] = [];
	stream.subscribe((type, data) => events.push({ type, data }));
	const base = Math.floor(Date.now() / 1_000) * 1_000 - 10_000;
	type Bounds = { from: number; to: number };
	const args: { from: number; to: number; writers?: Bounds }[] = [];
	const calls = {
		query: [] as number[],
		args,
		txgs: 0,
		outcomes: [] as [string, TxgSyncStamp[]][],
		drives: 0,
		ebpfDrains: 0,
		drainedSince: [] as number[],
		info: 0,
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
	if (mode === 'kstat' || mode === 'idle' || writerReplay)
		rows.push({
			kind: 'txg_sync',
			pool: 'tank',
			txg: 41,
			mono_us: 7_000_000,
			first_ms: base + 2_900,
			last_ms: base + 2_900,
		});
	if (writerReplay) {
		for (const [comm, offset] of [
			['early-writer', 1_800],
			['late-writer', 3_350],
		] as const) {
			rows.push({
				kind: 'txg_writer',
				pool: 'tank',
				txg: 41,
				verified: true,
				first_ms: base + offset,
				last_ms: base + offset,
				proc: { ...process, comm },
			});
		}
	}
	const df = (n: number, device: string, stagger: number): Drive => ({
		device,
		pool: 'tank',
		model: 'WD',
		serial: device === '/dev/sda' ? 'FAKE-A' : 'FAKE-B',
		state: n < 3 ? (device === '/dev/sdb' && peer ? (peer === 'awake' ? 'ACTIVE' : 'UNKNOWN') : 'STANDBY') : 'ACTIVE',
		checked_at: checked ? base + n * 1_000 + stagger : undefined,
	});
	const probe = {
		health: async () => {},
		describe: () => 'replay',
		info: async () => ({
			capture: typeof capture === 'function' ? capture(++calls.info) : capture,
			enhanced_tracing: settledFrom !== null ? { requested: true, state: 'on', since_ms: base } : undefined,
			platform: { state: 'disabled' },
		}),
		drives: async () => {
			const n = ++calls.drives;
			if (mode === 'missing' && n === 4) return [df(n, '/dev/sdb', 400)];
			return [df(n, '/dev/sda', 200), df(n, '/dev/sdb', 400)];
		},
		pools: async () => (zvols ? [{ name: 'tank', health: 'ONLINE', vdevs: [], has_zvols: true }] : []),
		zfsActivity: async () => [{ pool: 'tank', kind: 'scrub', at: new Date(base + 3_000).toISOString() }],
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
				written: (mode === 'kstat' && answered) || writerReplay ? [{ ...write, birth_ms: base + 1_700 }] : [],
				idle: mode === 'idle' && answered ? [41] : [],
			};
		},
		journalEntries: async () => [],
		diskStats: async () =>
			sampledReads === undefined
				? []
				: ['sda', 'sdb'].map(device => ({
						device,
						from: new Date(base + 1_000).toISOString(),
						to: new Date(base + (mode === 'drain' ? 3_170 : 2_600)).toISOString(),
						delta: {
							reads_completed: sampledReads,
							writes_completed: 0,
							sectors_read: 0,
							sectors_written: 0,
							io_ticks: 0,
						},
					})),
		ioQuery: async (from: number, to: number, _signal: AbortSignal, writers?: Bounds) => {
			calls.query.push(to);
			args.push({ from, to, ...(writers ? { writers } : {}) });
			const n = calls.query.length;
			await beforeQuery?.(n);
			const settled = settledFrom !== null && n >= settledFrom;
			return {
				rows: writerReplay
					? rows.filter(row => {
							if (row.proc?.comm === 'late-writer' && settledFrom !== null && !settled) return false;
							const bounds = row.kind === 'txg_writer' && writers ? writers : { from, to };
							return row.last_ms >= bounds.from && row.first_ms <= bounds.to;
						})
					: rows,
				...(settledFrom !== null ? { writers_settled_ms: base + (settled ? 5_000 : 2_850) } : {}),
				from_ms: base,
				through_ms: mode === 'drain' && calls.query.length === 1 ? base + 3_150 : base + 5_000,
				next_seq: rows.length,
				dropped: 0,
				gaps: gapPool ? [{ from_ms: base + 2_500, to_ms: base + 3_000, pool: gapPool, reason: 'inactive' }] : [],
			};
		},
		ioDrain: async (since: number) => {
			calls.ebpfDrains++;
			calls.drainedSince.push(since);
			return { rows: [], from_ms: base, through_ms: base, next_seq: calls.ebpfDrains, dropped: 0, gaps: [] };
		},
	} as unknown as ProbeClient;
	const poller = startPoller({ db, probe, stream, intervalOverrideSeconds: 0.03, log: silent });
	const wake = () => listWakeEvents(db, {})[0] as { id: number; woken_at: number } | undefined;
	return { db, poller, events, base, calls, wake };
}

test('a drive that disappears closes its awake observation before reappearing', async () => {
	const fixture = replay({ state: 'active' }, true, 'missing');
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
	const fixture = replay({ state: 'active' }, true);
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
	const fixture = replay({ state: 'active' }, true);
	try {
		await fixture.poller.started;
		await wait(() => fixture.events.some(e => e.type === 'wake'));
		expect(fixture.calls.query).toEqual([fixture.base + 3_200]);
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

test.each([
	['awake', 0, 'medium'],
	['awake', 1, 'high'],
	['awake', undefined, 'high'],
	['late', 0, 'high'],
	[undefined, 0, 'high'],
] as const)(
	'grades a named pool read with peer=%s and sampled reads=%s as %s',
	async (peer, sampledReads, confidence) => {
		const fixture = replay({ state: 'active' }, true, 'immediate', undefined, { peer, sampledReads });
		try {
			await fixture.poller.started;
			await wait(() => fixture.events.some(e => e.type === 'wake'));
			expect(fixture.wake()).toMatchObject({
				attribution_status: 'confirmed',
				attribution_source: 'disk_read',
				attribution_confidence: confidence,
			});
			if (confidence === 'medium')
				expect(listAttributions(fixture.db, 1)[0]).toMatchObject({
					detail: expect.stringContaining('zero sampled read completions'),
				});
		} finally {
			await fixture.poller.stop();
			fixture.db.close();
		}
	},
);

test.each([
	['awake', 'medium'],
	['late', 'high'],
] as const)('a read attribution retry keeps the original peer observation when peer=%s', async (peer, confidence) => {
	const fixture = replay({ state: 'active' }, true, 'drain', undefined, { peer, sampledReads: 0 });
	try {
		await fixture.poller.started;
		await wait(() => fixture.events.some(e => e.type === 'wake-attribution'));
		expect(fixture.wake()).toMatchObject({
			attribution_source: 'disk_read',
			attribution_confidence: confidence,
		});
	} finally {
		await fixture.poller.stop();
		fixture.db.close();
	}
});

for (const mode of ['drain', 'kstat', 'idle'] as const) {
	const scenario = mode === 'kstat' ? ' with another pool excluded' : '';
	test(`retries a late ${mode} exactly once on the same wake${scenario}`, async () => {
		const fixture = replay({ state: 'active' }, true, mode, undefined, {
			gapPool: mode === 'kstat' ? 'pool2' : undefined,
		});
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

for (const mode of ['writers', 'slow-writers', 'legacy-writers'] as const) {
	test(`a ${mode} probe revisits the same confirmed flush and adds a writer that returned late`, async () => {
		const fixture = replay({ state: 'active', txg_writers: true, missing_hooks: ['mmap_write'] }, true, mode);
		const summary = () => attributions(fixture.db).map(a => [a.source, a.process_name, a.is_primary]);
		try {
			await fixture.poller.started;
			await wait(() => fixture.events.some(e => e.type === 'wake'));
			const initial = fixture.wake();
			expect(initial).toMatchObject({ id: 1, attribution_status: 'confirmed', attribution_source: 'txg_writer' });
			expect(summary()[0]).toEqual(['txg_writer', 'early-writer', 1]);
			expect(summary().slice(1).sort()).toEqual([
				['txg', 'ZFS txg sync', 0],
				['zfs', 'ZFS scrub', 0],
			]);

			await wait(() => fixture.events.some(e => e.type === 'wake-attribution'));
			const drives = fixture.calls.drives;
			await wait(() => fixture.calls.drives >= drives + 3);
			expect(fixture.wake()).toMatchObject({ id: 1, woken_at: initial!.woken_at, attribution_status: 'confirmed' });
			const attrs = attributions(fixture.db);
			expect(attrs.filter(a => a.is_primary)).toHaveLength(1);
			expect(attrs.find(a => a.source === 'txg')).toMatchObject({ relation: 'flush', is_primary: 0 });
			// A missing mmap activity hook cannot hide a TXG membership that it never supplies.
			if (mode === 'writers') expect(fixture.wake()).toMatchObject({ attribution_confidence: 'high' });
			const writers = attrs.filter(a => a.source === 'txg_writer');
			expect(writers.map(a => a.process_name).sort()).toEqual(['early-writer', 'late-writer']);
			expect(writers.map(a => [a.is_primary, a.relation]).sort()).toEqual([
				[0, 'tie'],
				[1, null],
			]);
			expect(attrs.filter(a => a.source === 'zfs')).toHaveLength(1);
			expect(fixture.db.query('SELECT COUNT(*) AS n FROM wake_smb_samples WHERE wake_event_id = 1').get()).toEqual({
				n: 1,
			});
			expect(fixture.events.filter(e => e.type === 'wake')).toHaveLength(1);
			expect(fixture.events.filter(e => e.type === 'wake-attribution')).toHaveLength(1);

			const { base } = fixture;
			const bracket = { from: base + 2_200, to: base + 3_200 };
			const queries = fixture.calls.args;
			expect(queries).toHaveLength(mode === 'slow-writers' ? 3 : 2);
			if (mode === 'legacy-writers') {
				expect(queries).toEqual([
					{ from: bracket.from - 300_000, to: bracket.to },
					{ from: bracket.from - 300_000, to: bracket.to + 300_000 },
				]);
			} else {
				for (const query of queries) {
					expect(query).toMatchObject({
						from: bracket.from - LIKELY_WRITER_LOOKBACK_MS,
						to: bracket.to,
						writers: { from: bracket.from - 300_000 },
					});
					expect(query.writers!.to).toBeGreaterThanOrEqual(base + 10_000);
				}
			}
		} finally {
			await fixture.poller.stop();
			fixture.db.close();
		}
	});
}

test('a failed writer revisit keeps the confirmed flush waiting for its late writer', async () => {
	const fixture = replay(
		{ state: 'active', txg_writers: true, missing_hooks: ['mmap_write'] },
		true,
		'slow-writers',
		async n => {
			if (n === 2) throw new Error('probe timeout');
		},
	);
	try {
		await fixture.poller.started;
		await wait(() => fixture.events.some(e => e.type === 'wake-attribution'));
		const writers = attributions(fixture.db)
			.filter(a => a.source === 'txg_writer')
			.map(a => a.process_name)
			.sort();
		expect(writers).toEqual(['early-writer', 'late-writer']);
	} finally {
		await fixture.poller.stop();
		fixture.db.close();
	}
});

const WRITE_HOOKS = ['fallocate', 'copy_range', 'posix_acl', 'nfs4_acl', 'trusted_xattr'];
test.each(WRITE_HOOKS)('a missing %s hook qualifies the writer set after the observed writers settle', async hook => {
	const fixture = replay({ state: 'active', verdict: 'partial', missing_hooks: [hook] }, true, 'writers');
	try {
		await fixture.poller.started;
		await wait(() => fixture.events.some(e => e.type === 'wake-attribution'));
		expect(fixture.wake()).toMatchObject({
			waker_process: 'early-writer',
			attribution_source: 'txg_writer',
			attribution_confidence: 'medium',
		});
		expect(attributions(fixture.db).find(a => a.relation === 'flush')).toMatchObject({
			detail: expect.stringContaining('writer capture incomplete (a write hook is missing)'),
		});
	} finally {
		await fixture.poller.stop();
		fixture.db.close();
	}
});

test('a flush on a pool with zvols keeps the first writer primary after its writers settle (#677)', async () => {
	const fixture = replay({ state: 'active', txg_writers: true }, true, 'writers', undefined, {
		zvols: true,
	});
	try {
		await fixture.poller.started;
		await wait(() => fixture.events.some(e => e.type === 'wake-attribution'));
		const attrs = listAttributions(fixture.db, 1) as (AttributionRow & { detail: string | null })[];
		const primary = attrs.filter(a => a.is_primary);
		expect(primary.map(a => [a.source, a.process_name])).toEqual([['txg_writer', 'early-writer']]);
		expect(attrs.find(a => a.relation === 'flush')!.detail).toContain(
			'writer capture incomplete (zvol writes are not visible)',
		);
		const writers = attrs.filter(a => a.source === 'txg_writer');
		expect(writers.map(a => a.process_name).sort()).toEqual(['early-writer', 'late-writer']);
		expect(writers.find(a => !a.is_primary)?.relation).toBe('tie');
		const now = Math.floor(Date.now() / 1_000);
		expect(getCaptureCoverage(fixture.db, now).pools).toEqual([
			expect.objectContaining({ pool: 'tank', has_zvols: true }),
		]);
	} finally {
		await fixture.poller.stop();
		fixture.db.close();
	}
});

test('a writer revisit dequeued before a restore never updates or requeues the restored wake', async () => {
	let release = () => {};
	const held = new Promise<void>(resolve => {
		release = resolve;
	});
	const fixture = replay({ state: 'active', txg_writers: true }, true, 'slow-writers', async call => {
		if (call === 2) await held;
	});
	try {
		await fixture.poller.started;
		await wait(() => fixture.calls.query.length === 2);
		const restored = fixture.wake();
		const attrs = listAttributions(fixture.db, 1);
		fixture.poller.renewSession();
		release();
		const drives = fixture.calls.drives;
		await wait(() => fixture.calls.drives >= drives + 3);
		expect(fixture.calls.query).toHaveLength(2);
		expect(fixture.wake()).toEqual(restored);
		expect(listAttributions(fixture.db, 1)).toEqual(attrs);
		expect(fixture.events.filter(e => e.type === 'wake-attribution')).toEqual([]);
	} finally {
		release();
		await fixture.poller.stop();
		fixture.db.close();
	}
});

test('a wake retry dequeued before a restore never updates the restored wake', async () => {
	let release = () => {};
	const held = new Promise<void>(resolve => {
		release = resolve;
	});
	const fixture = replay({ state: 'active' }, true, 'drain', async call => {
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
	const fixture = replay({ state: 'active' }, true, 'immediate', async call => {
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

for (const capture of [undefined, { state: 'starting' } as const, { state: 'active' } as const]) {
	test(`a wake without checked_at is unavailable and never queried (capture ${capture?.state ?? 'absent'})`, async () => {
		const fixture = replay(capture, false);
		try {
			await fixture.poller.started;
			await wait(() => fixture.events.some(e => e.type === 'wake'));
			expect(fixture.calls.query).toHaveLength(0);
			expect(fixture.wake()).toMatchObject({ waker_process: null, attribution_status: 'unavailable' });
		} finally {
			await fixture.poller.stop();
			fixture.db.close();
		}
	});
}

test('capture not active leaves the wake unavailable without querying the probe', async () => {
	const fixture = replay({ state: 'starting' }, true);
	try {
		await fixture.poller.started;
		await wait(() => fixture.events.some(e => e.type === 'wake'));
		expect(fixture.calls.query).toHaveLength(0);
		expect(fixture.calls.ebpfDrains).toBe(0);
		expect(fixture.wake()).toMatchObject({ waker_process: null, attribution_status: 'unavailable' });
	} finally {
		await fixture.poller.stop();
		fixture.db.close();
	}
});

// A probe restart reports capture not yet attached, then attached again.
test('capture returning after a probe restart writes no change marker and keeps the power bracket', async () => {
	const fixture = replay(call => ({ state: call === 2 ? 'starting' : 'active' }), true);
	try {
		await fixture.poller.started;
		await wait(() => fixture.events.some(e => e.type === 'wake'));
		expect(fixture.calls.info).toBeGreaterThanOrEqual(3);
		expect(fixture.calls.query).toEqual([fixture.base + 3_200]);
		expect(fixture.wake()).toMatchObject({ attribution_status: 'confirmed', waker_process: 'reader' });
		expect(fixture.db.query('SELECT COUNT(*) AS n FROM change_markers').get()).toEqual({ n: 0 });
	} finally {
		await fixture.poller.stop();
		fixture.db.close();
	}
});

test('a failed attribution-health write still records the attributed wake', async () => {
	// A prior failure makes the success write real; the triggers make every health write fail.
	const failHealthWrites = (db: ReturnType<typeof openMemoryDb>) => {
		db.run(`INSERT INTO config (key, value) VALUES ('attribution_failures', '{"capture":1}')`);
		for (const op of ['INSERT', 'UPDATE'])
			db.run(`
				CREATE TRIGGER fail_health_${op.toLowerCase()} BEFORE ${op} ON config
				WHEN NEW.key = 'attribution_failures'
				BEGIN SELECT RAISE(ABORT, 'disk full'); END
			`);
	};
	const fixture = replay({ state: 'active' }, true, 'immediate', undefined, {
		setupDb: failHealthWrites,
	});
	try {
		await fixture.poller.started;
		await wait(() => fixture.events.some(e => e.type === 'wake'));
		expect(fixture.calls.query).toHaveLength(1);
		expect(fixture.wake()).toMatchObject({ attribution_status: 'confirmed', waker_process: 'reader' });
	} finally {
		await fixture.poller.stop();
		fixture.db.close();
	}
});

test('capture stopping drops a pending wake retry without querying the probe', async () => {
	// The wake (tick 3) needs a retry; capture is gone from the next tick on.
	const fixture = replay(call => ({ state: call <= 3 ? 'active' : 'unavailable' }), true, 'drain');
	try {
		await fixture.poller.started;
		await wait(() => fixture.events.some(e => e.type === 'wake'));
		await wait(() => fixture.calls.drives >= 6);
		expect(fixture.calls.query).toHaveLength(1);
		expect(fixture.events.filter(e => e.type === 'wake-attribution')).toHaveLength(0);
		expect(fixture.wake()).toMatchObject({ waker_process: null, attribution_status: 'unavailable' });
	} finally {
		await fixture.poller.stop();
		fixture.db.close();
	}
});

test('core startup discards the cached capture status while waiting for the new probe sample', async () => {
	const db = openMemoryDb();
	const now = Math.floor(Date.now() / 1_000);
	stampProbeContact(db, now - 1, undefined);
	stampCaptureStatus(db, { capture: { state: 'active', since_ms: (now - 600) * 1000 } }, now - 1);
	const probe = {
		health: async (signal: AbortSignal) => {
			if (!signal.aborted)
				await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
		},
		describe: () => 'replay',
	} as unknown as ProbeClient;
	const poller = startPoller({ db, stream: new EventStream(), probe, log: silent });
	try {
		expect(getCaptureCoverage(db, now).status).toBeNull();
	} finally {
		await poller.stop();
		db.close();
	}
});

test('stamps the probe capture status for the System page', async () => {
	const fixture = replay({ state: 'active', verdict: 'partial', missing_hooks: ['mmap_write'] }, true);
	try {
		await fixture.poller.started;
		await wait(() => getCaptureCoverage(fixture.db, Math.floor(Date.now() / 1_000)).status !== null);
		expect(getCaptureCoverage(fixture.db, Math.floor(Date.now() / 1_000)).status).toMatchObject({
			state: 'active',
			verdict: 'partial',
			missing_hooks: ['mmap_write'],
		});
	} finally {
		await fixture.poller.stop();
		fixture.db.close();
	}
});

test('new activity remains pending across the power check and a late capture retry', async () => {
	const observed: (string | undefined)[] = [];
	const fixture = replay({ state: 'active' }, true, 'drain', async () => {
		observed.push(fixture.poller.pendingWake(session));
	});
	const at = fixture.base / 1000 + 2;
	const session = { pool: 'tank', started_at: at, ended_at: at };
	try {
		await fixture.poller.started;
		await wait(() => fixture.calls.drives >= 5);
		expect(observed).toEqual(['power', 'evidence']);
		expect(fixture.poller.pendingWake(session)).toBeUndefined();
		const fresh = { ...session, started_at: at + 100, ended_at: at + 100 };
		expect(fixture.poller.pendingWake(fresh)).toBe('power');
		fixture.poller.renewSession();
		expect(fixture.poller.pendingWake(fresh)).toBeUndefined();
	} finally {
		await fixture.poller.stop();
		fixture.db.close();
	}
});
