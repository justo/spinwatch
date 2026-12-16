import { describe, expect, test } from 'bun:test';
import type { IoCaptureGap, IoCaptureResult, IoCaptureRow, ProbeClient, TxgOutcomes, TxgSample } from '../probe-client';
import { buildCaptureAttribution, poolPowerBracket, readTxgOutcomes } from './ebpf';

const bracket = { from: 10_000, to: 15_000 };
const row = (kind: IoCaptureRow['kind'], at: number, extras: Partial<IoCaptureRow> = {}): IoCaptureRow => ({
	kind,
	pool: 'tank',
	first_ms: at,
	last_ms: at,
	...(kind === 'txg_sync' ? { mono_us: at * 1_000 } : {}),
	...extras,
});
const actor = (comm: string) => ({ pid: 2, start: '100', comm });
const feed = (rows: IoCaptureRow[], extras: Partial<IoCaptureResult> = {}): IoCaptureResult => ({
	rows,
	next_seq: 42,
	dropped: 0,
	from_ms: bracket.from,
	through_ms: bracket.to,
	gaps: [],
	...extras,
});
const kstat = (txg: number, pool = 'tank', nwritten = 512): TxgSample => ({
	pool,
	txg,
	nwritten,
	ndirty: 64,
	at: new Date(20_000).toISOString(),
});
const known = (written: TxgSample[], idle: number[] = []): TxgOutcomes => ({ pool: 'tank', written, idle });

describe('eBPF wake evidence', () => {
	test('brackets the earliest possible pool wake across all waking siblings', () => {
		expect(
			poolPowerBracket([
				{ standby: 7_000, awake: 15_000 },
				{ standby: 10_000, awake: 16_000 },
			]),
		).toEqual({ from: 7_000, to: 15_000 });
		expect(poolPowerBracket([{ standby: 10_000 }, { standby: 8_000, awake: 15_000 }])).toBeNull();
		expect(poolPowerBracket([{ awake: 15_000 }, { standby: 8_000, awake: 16_000 }])).toBeNull();
		expect(poolPowerBracket([{ standby: 16_000, awake: 15_000 }])).toBeNull();
	});

	test('takes the earliest eligible miss in the right pool, regardless of row order', () => {
		const result = buildCaptureAttribution(
			feed([
				row('disk_read', 14_900, { proc: actor('later') }),
				row('disk_read', 10_001, { pool: 'pool2', proc: actor('other-pool') }),
				row('activity', 10_100, { op: 'read', proc: actor('cached') }),
				row('disk_read', 9_999, { proc: actor('before') }),
				row('disk_read', 11_999, { proc: actor('reader') }),
				row('disk_read', 15_001, { proc: actor('after') }),
			]),
			'tank',
			bracket,
			null,
			false,
			false,
		);
		expect(result).toMatchObject({
			status: 'confirmed',
			retry: false,
			attrs: [
				{ process_name: 'reader', source: 'disk_read', confidence: 'high', first_event_at: 11, is_primary: true },
			],
		});
	});

	test('cached activity by itself leaves the cause unresolved', () => {
		expect(
			buildCaptureAttribution(
				feed([row('activity', 10_100, { op: 'read', proc: actor('cached') })]),
				'tank',
				bracket,
				null,
				false,
				false,
			),
		).toEqual({ status: 'unresolved', attrs: [], retry: false });
	});

	test('joins only write-bearing kstats and verified writers by the exact pool and TXG', () => {
		const rows = [
			row('txg_sync', 12_601, { txg: 40 }),
			row('txg_sync', 11_999, { txg: 41 }),
			row('disk_read', 12_500, { proc: actor('reader') }),
			row('txg_writer', 7_000, { txg: 41, proc: actor('writer'), verified: true }),
			row('txg_writer', 8_000, { pool: 'pool2', txg: 41, proc: actor('other-pool'), verified: true }),
			row('txg_writer', 8_100, { txg: 40, proc: actor('other-txg'), verified: true }),
			row('txg_writer', 8_200, { txg: 41, proc: actor('unverified'), verified: false }),
		];
		const outcomes = known([kstat(41)], [40]);
		const result = buildCaptureAttribution(feed(rows), 'tank', bracket, outcomes, true, false);
		expect(result.attrs.map(a => [a.process_name, a.first_event_at, a.is_primary ?? false])).toEqual([
			['writer', 7, true],
			['ZFS txg sync', 11, false],
		]);
		expect(result.attrs[1]).toMatchObject({ detail: 'txg 41 · 512 B flushed', relation: 'flush' });
		expect(buildCaptureAttribution(feed(rows.slice(0, 3)), 'tank', bracket, outcomes, true, false).attrs).toHaveLength(
			1,
		);
	});

	test('names verified SMB and restic writers in the summary for a shared flush', () => {
		const rows = [
			row('txg_sync', 12_000, { txg: 41 }),
			row('txg_writer', 11_001, {
				dataset: 'tank/share',
				txg: 41,
				verified: true,
				proc: { ...actor('smbd'), cmdline: 'smbd --foreground' },
			}),
			row('txg_writer', 11_002, {
				dataset: 'tank/backups',
				txg: 41,
				verified: true,
				proc: { ...actor('restic'), pid: 3, container: 'backup', cmdline: 'restic --json -r ./repository backup .' },
			}),
		];
		const { attrs } = buildCaptureAttribution(feed(rows), 'tank', bracket, known([kstat(41)]), true, false);
		expect(attrs).toHaveLength(3);
		expect(attrs[0]?.is_primary).toBe(true);
		expect(attrs[0]?.process_name).toBe('smbd');
		expect(attrs[1]?.relation).toBe('tie');
		expect(attrs.slice(0, 2)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					raw_process_name: 'smbd',
					dataset: 'tank/share',
					identity: expect.objectContaining({ commandLine: 'smbd --foreground' }),
				}),
				expect.objectContaining({
					raw_process_name: 'restic',
					container_name: 'backup',
					dataset: 'tank/backups',
					identity: expect.objectContaining({ commandLine: 'restic --json -r ./repository backup .' }),
				}),
			]),
		);
		expect(attrs[2]).toMatchObject({ process_name: 'ZFS txg sync', relation: 'flush' });
	});

	test('an earlier or tied unmatched TXG blocks a later read even after retry', () => {
		const miss = row('disk_read', 13_000, { proc: actor('reader') });
		for (const at of [12_000, 13_000]) {
			const rows = [miss, row('txg_sync', at, { txg: 41 })];
			for (const unrelated of [
				known([kstat(40), kstat(42)]),
				{ ...known([kstat(41, 'pool2')], [41]), pool: 'pool2' },
			]) {
				expect(buildCaptureAttribution(feed(rows), 'tank', bracket, unrelated, false, false)).toEqual({
					status: 'unavailable',
					retry: true,
					attrs: [],
				});
				expect(buildCaptureAttribution(feed(rows), 'tank', bracket, unrelated, true, false)).toEqual({
					status: 'unavailable',
					retry: false,
					attrs: [],
				});
			}
		}
	});

	test('an idle TXG before a read miss does not hide the reader', () => {
		const rows = [
			row('txg_sync', 11_000, { txg: 40 }),
			row('txg_sync', 12_000, { txg: 41 }),
			row('disk_read', 13_000, { proc: actor('reader') }),
		];
		const idle = known([], [40, 41]);
		for (const lastAttempt of [false, true]) {
			expect(buildCaptureAttribution(feed(rows), 'tank', bracket, idle, lastAttempt, false)).toEqual({
				status: 'confirmed',
				retry: false,
				attrs: [expect.objectContaining({ process_name: 'reader', source: 'disk_read', is_primary: true })],
			});
		}
		const idleOnly = feed(rows.slice(0, 2));
		expect(buildCaptureAttribution(idleOnly, 'tank', bracket, idle, true, false)).toEqual({
			status: 'unresolved',
			retry: false,
			attrs: [],
		});
	});

	test('a sync the probe cannot answer for still defers the read', () => {
		const rows = [row('txg_sync', 12_000, { txg: 41 }), row('disk_read', 13_000, { proc: actor('reader') })];
		for (const outcomes of [
			null,
			known([]),
			known([], [40, 42]),
			{ ...known([], [41]), pool: 'pool2' },
			known([kstat(41, 'tank', 0)]),
			known([kstat(41, 'pool2')]),
			known([kstat(41)], [41]),
		]) {
			for (const lastAttempt of [false, true]) {
				expect(buildCaptureAttribution(feed(rows), 'tank', bracket, outcomes, lastAttempt, false)).toEqual({
					status: 'unavailable',
					retry: !lastAttempt,
					attrs: [],
				});
			}
		}
	});

	// #660 review: a same-name pool's idle answer reached a sync it could not be matched to.
	test('an answer applies only to a sync asked by its own stamp', () => {
		const reader = row('disk_read', 13_000, { proc: actor('reader') });
		const idle = known([], [41]);
		for (const sync of [
			row('txg_sync', 12_000, { txg: 41, mono_us: undefined }),
			row('txg_sync', 12_000, { txg: 41, mono_us: 0 }),
		]) {
			expect(buildCaptureAttribution(feed([sync, reader]), 'tank', bracket, idle, true, false).status).toBe(
				'unavailable',
			);
		}
		const twice = [row('txg_sync', 11_000, { txg: 41 }), row('txg_sync', 12_000, { txg: 41 }), reader];
		expect(buildCaptureAttribution(feed(twice), 'tank', bracket, idle, true, false).status).toBe('unavailable');
		expect(buildCaptureAttribution(feed(twice.slice(1)), 'tank', bracket, idle, true, false)).toMatchObject({
			status: 'confirmed',
			attrs: [{ process_name: 'reader', is_primary: true }],
		});
	});

	test('asks the probe for each stamped sync of a txg seen once', async () => {
		const asked: unknown[] = [];
		const probe = {
			zfsTxgOutcomes: async (pool: string, syncs: unknown) => {
				asked.push([pool, syncs]);
				return known([], [42]);
			},
		} as unknown as ProbeClient;
		const syncs = [
			row('txg_sync', 12_500, { txg: 43 }),
			row('txg_sync', 11_000, { txg: 41 }),
			row('txg_sync', 11_500, { txg: 41 }),
			row('txg_sync', 12_000, { txg: 42 }),
			row('txg_sync', 13_000, { txg: 44, mono_us: undefined }),
		];
		expect(await readTxgOutcomes(probe, 'tank', syncs, new AbortController().signal)).toEqual(known([], [42]));
		expect(asked).toEqual([
			[
				'tank',
				[
					{ txg: 42, mono_us: 12_000_000 },
					{ txg: 43, mono_us: 12_500_000 },
				],
			],
		]);
		expect(await readTxgOutcomes(probe, 'tank', syncs.slice(1, 3), new AbortController().signal)).toBeNull();
		expect(asked).toHaveLength(1);
	});

	test('a write-bearing TXG keeps its verified writer', () => {
		const rows = [
			row('txg_sync', 11_000, { txg: 41 }),
			row('txg_writer', 9_000, { txg: 41, proc: actor('writer'), verified: true }),
			row('disk_read', 13_000, { proc: actor('reader') }),
		];
		// #660 review: the probe stamped this write 302s late, past the window samples were once read in.
		const late = { ...kstat(41), at: new Date(bracket.to + 302_000).toISOString() };
		for (const outcomes of [known([kstat(41)]), known([late], [40, 42])]) {
			const result = buildCaptureAttribution(feed(rows), 'tank', bracket, outcomes, true, false);
			expect(result.attrs.map(a => [a.process_name, a.is_primary ?? false, a.relation])).toEqual([
				['writer', true, undefined],
				['ZFS txg sync', false, 'flush'],
			]);
		}
	});

	test('a retry reads only evidence inside the original bracket', () => {
		const inside = [row('txg_sync', 12_000, { txg: 41 }), row('disk_read', 13_000, { proc: actor('reader') })];
		const outside = [
			row('txg_sync', 15_100, { txg: 42 }),
			row('disk_read', 15_200, { proc: actor('later-reader') }),
			row('txg_sync', 9_000, { txg: 40 }),
		];
		const extended = feed([...outside, ...inside], { through_ms: bracket.to + 300_000 });
		const outcomes = known([kstat(40), kstat(42)], [41]);
		expect(buildCaptureAttribution(extended, 'tank', bracket, outcomes, true, false)).toEqual({
			status: 'confirmed',
			retry: false,
			attrs: [expect.objectContaining({ process_name: 'reader', is_primary: true })],
		});
		expect(
			buildCaptureAttribution(feed(outside, { through_ms: bracket.to + 300_000 }), 'tank', bracket, null, true, false),
		).toEqual({ status: 'unresolved', retry: false, attrs: [] });
	});

	test('rejects holes, expired coverage, and an aggregate spanning standby', () => {
		const miss = row('disk_read', 11_000, { proc: actor('reader') });
		for (const result of [
			feed([miss], { from_ms: 10_001 }),
			feed([miss], { dropped: 1, gaps: [{ from_ms: 9_900, to_ms: 10_000 }] }),
			feed([miss, row('disk_read', 10_000, { proc: actor('boundary') })]),
			feed([miss, row('txg_sync', 10_000, { txg: 41 })]),
			feed([miss], { dropped: 2, gaps: [{ from_ms: 10_100, to_ms: 10_149 }] }),
			feed([miss, row('disk_read', 9_900, { last_ms: 10_800, proc: actor('straddling') })]),
		]) {
			expect(buildCaptureAttribution(result, 'tank', bracket, null, false, false)).toEqual({
				status: 'unavailable',
				retry: false,
				attrs: [],
			});
		}
		expect(buildCaptureAttribution(feed([miss], { through_ms: 14_999 }), 'tank', bracket, null, false, false)).toEqual({
			status: 'unavailable',
			retry: true,
			attrs: [],
		});
	});

	test('only read, sync and unscoped gaps in the bracket gate the wake', () => {
		const miss = row('disk_read', 11_000, { proc: actor('reader') });
		const gap = (stream?: string) => ({ from_ms: 10_500, to_ms: 10_600, ...(stream ? { stream } : {}) });
		for (const stream of ['activity', 'execs', 'bytes', 'txg_writers']) {
			expect(
				buildCaptureAttribution(feed([miss], { gaps: [gap(stream)] }), 'tank', bracket, null, false, false),
			).toMatchObject({ status: 'confirmed', attrs: [{ process_name: 'reader', is_primary: true }] });
			expect(
				buildCaptureAttribution(
					feed([miss], { gaps: [gap(stream)], through_ms: 14_999 }),
					'tank',
					bracket,
					null,
					false,
					false,
				),
			).toEqual({ status: 'unavailable', retry: true, attrs: [] });
		}
		for (const stream of ['disk_reads', 'txg_syncs', undefined, 'future_stream']) {
			for (const through_ms of [bracket.to, 14_999]) {
				expect(
					buildCaptureAttribution(
						feed([miss], { gaps: [gap(stream)], through_ms }),
						'tank',
						bracket,
						null,
						false,
						false,
					),
				).toEqual({ status: 'unavailable', retry: false, attrs: [] });
			}
		}
	});

	test('pool-scoped gaps block only the affected wake and its retries', () => {
		const rows = [
			row('disk_read', 11_000, { proc: actor('reader') }),
			row('disk_read', 11_000, { pool: 'pool2', proc: actor('other-reader') }),
		];
		const inactive = { from_ms: 10_500, to_ms: 11_500, pool: 'pool2', reason: 'inactive' } as const;
		for (const gap of [inactive, { ...inactive, stream: 'disk_reads' }]) {
			const complete = feed(rows, { gaps: [gap] });
			const late = { ...complete, through_ms: bracket.to - 1 };
			expect(buildCaptureAttribution(complete, 'tank', bracket, null, false, false)).toMatchObject({
				status: 'confirmed',
				retry: false,
				attrs: [{ process_name: 'reader', is_primary: true }],
			});
			expect(buildCaptureAttribution(late, 'tank', bracket, null, false, false)).toEqual({
				status: 'unavailable',
				retry: true,
				attrs: [],
			});
			for (const result of [complete, late]) {
				expect(buildCaptureAttribution(result, 'pool2', bracket, null, false, false)).toEqual({
					status: 'unavailable',
					retry: false,
					attrs: [],
				});
			}
		}
	});

	test('a writer gap is recorded on the flush without hiding the verified writer', () => {
		const sync = row('txg_sync', 12_000, { last_ms: 12_400, txg: 41 });
		const writer = row('txg_writer', 6_000, { last_ms: 6_500, txg: 41, proc: actor('writer'), verified: true });
		const attribute = (gaps: IoCaptureResult['gaps']) =>
			buildCaptureAttribution(feed([sync, writer], { gaps }), 'tank', bracket, known([kstat(41)]), true, false);
		for (const gaps of [
			[{ from_ms: 13_000, to_ms: 13_100, stream: 'txg_writers' }],
			[{ from_ms: 8_000, to_ms: 8_100, stream: 'txg_writers' }],
			[{ from_ms: 12_300, to_ms: 12_300, stream: 'txg_writers' }],
			[{ from_ms: 8_000, to_ms: 8_100 }],
			[{ from_ms: 8_000, to_ms: 8_100, stream: 'future_stream' }],
		]) {
			const result = attribute(gaps);
			expect(result.status).toBe('confirmed');
			expect(result.attrs).toMatchObject([
				{ process_name: 'writer', source: 'txg_writer', is_primary: true, detail: 'Verified writer in TXG 41' },
				{
					process_name: 'ZFS txg sync',
					relation: 'flush',
					detail: 'txg 41 · 512 B flushed · writer capture incomplete',
				},
			]);
			expect(result.attrs[0]?.relation).toBeUndefined();
		}
		for (const gaps of [
			[],
			[{ from_ms: 5_000, to_ms: 5_999, stream: 'txg_writers' }],
			[{ from_ms: 8_000, to_ms: 8_100, stream: 'activity' }],
			[{ from_ms: 8_000, to_ms: 8_100, stream: 'txg_writers', pool: 'pool2', reason: 'inactive' }],
			[{ from_ms: 8_000, to_ms: 8_100, stream: 'execs' }],
			[{ from_ms: 8_000, to_ms: 8_100, stream: 'bytes' }],
		] satisfies IoCaptureGap[][]) {
			expect(attribute(gaps).attrs.map(a => [a.process_name, a.is_primary ?? false, a.relation])).toEqual([
				['writer', true, undefined],
				['ZFS txg sync', false, 'flush'],
			]);
		}
	});

	test('off → on → off retains verified writers and uses TXG birth to identify partial coverage', () => {
		const writer = row('txg_writer', 11_000, { txg: 41, proc: actor('writer'), verified: true });
		const sync = row('txg_sync', 12_000, { txg: 41 });
		const gaps = [
			{ from_ms: 5_000, to_ms: 9_999, stream: 'txg_writers', reason: 'inactive' as const },
			{ from_ms: 11_001, to_ms: 15_000, stream: 'txg_writers', reason: 'inactive' as const },
		];
		const attr = (birth: number, flush: IoCaptureRow, rows: IoCaptureRow[]) =>
			buildCaptureAttribution(
				feed([...rows, flush], { gaps, from_ms: 5_000 }),
				'tank',
				bracket,
				known([{ ...kstat(41), birth_ms: birth }]),
				true,
				false,
			).attrs;

		expect(attr(8_000, sync, [writer])).toMatchObject([
			{ source: 'txg_writer', is_primary: true, detail: 'Verified writer in TXG 41' },
			{ source: 'txg', relation: 'flush', detail: expect.stringContaining('writer capture incomplete') },
		]);
		expect(attr(10_000, { ...sync, first_ms: 11_000, last_ms: 11_000 }, [writer])[0]).toMatchObject({
			source: 'txg_writer',
			is_primary: true,
		});
		expect(attr(11_200, sync, [])[0]).toMatchObject({
			source: 'txg',
			detail: expect.stringContaining('writer capture incomplete'),
		});
	});

	test('names the first writer while waiting for late returns', () => {
		const sync = row('txg_sync', 12_000, { txg: 41 });
		const early = row('txg_writer', 11_000, { txg: 41, proc: actor('early'), verified: true });
		const late = row('txg_writer', 12_400, { txg: 41, proc: actor('late'), verified: true });
		const attribute = (rows: IoCaptureRow[], settled: number | undefined, final = false, untracked = false) =>
			buildCaptureAttribution(
				feed([sync, ...rows], settled === undefined ? {} : { writers_settled_ms: settled }),
				'tank',
				bracket,
				known([{ ...kstat(41), birth_ms: 10_500 }]),
				untracked && final,
				false,
				{ from: 5_000, untracked, final },
			);
		const flushes = [JSON.stringify([41, 12_000])];
		const summary = (attrs: ReturnType<typeof attribute>['attrs']) =>
			attrs.map(a => [a.source, a.process_name, a.is_primary ?? false, a.relation ?? null]);

		for (const pending of [attribute([early], 11_999), attribute([early], undefined, false, true)]) {
			expect(pending).toMatchObject({ status: 'confirmed', retry: true, flushes });
			expect(summary(pending.attrs)).toEqual([
				['txg_writer', 'early', true, null],
				['txg', 'ZFS txg sync', false, 'flush'],
			]);
			expect(pending.attrs[1]?.detail).toContain('writer capture incomplete');
		}
		for (const settled of [attribute([early, late], 12_000), attribute([early, late], undefined, true, true)]) {
			expect(settled).toMatchObject({ status: 'confirmed', retry: false, flushes });
			expect(settled.attrs.filter(a => a.is_primary)).toHaveLength(1);
			expect(settled.attrs.map(a => `${a.source}:${a.process_name}`).sort()).toEqual([
				'txg:ZFS txg sync',
				'txg_writer:early',
				'txg_writer:late',
			]);
			expect(settled.attrs.find(a => a.source === 'txg')).toMatchObject({ relation: 'flush' });
		}
		const expired = attribute([early], 11_999, true);
		expect(expired).toMatchObject({ retry: false, flushes });
		expect(expired.attrs[0]).toMatchObject({ source: 'txg_writer', is_primary: true });
		expect(expired.attrs[1]?.detail).toContain('writer capture incomplete');
	});

	test('a writer gap leaves an earlier read primary and never masks it', () => {
		const rows = [
			row('disk_read', 11_000, { proc: actor('reader') }),
			row('txg_sync', 12_000, { txg: 41 }),
			row('txg_writer', 9_000, { txg: 41, proc: actor('writer'), verified: true }),
		];
		const gaps = [{ from_ms: 10_100, to_ms: 14_000, stream: 'txg_writers' }];
		expect(
			buildCaptureAttribution(feed(rows, { gaps }), 'tank', bracket, known([kstat(41)]), true, false),
		).toMatchObject({
			status: 'confirmed',
			attrs: [{ process_name: 'reader', is_primary: true }],
		});
	});

	test('qualifies worker, mixed-vdev and same-millisecond evidence', () => {
		const worker = row('disk_read', 11_000, { proc: { ...actor('z_rd_int_7'), kernel_thread: true } });
		const read = row('disk_read', 11_000, { proc: actor('reader') });
		expect(buildCaptureAttribution(feed([worker, read]), 'tank', bracket, null, false, false).attrs).toMatchObject([
			{ process_name: 'z_rd_int_7', confidence: 'medium', detail: expect.stringContaining('ZFS worker') },
			{ process_name: 'reader', relation: 'tie', confidence: 'medium' },
		]);
		expect(buildCaptureAttribution(feed([read]), 'tank', bracket, null, false, true).attrs[0]).toMatchObject({
			confidence: 'medium',
			detail: expect.stringContaining('alternate vdevs'),
		});
	});
});
