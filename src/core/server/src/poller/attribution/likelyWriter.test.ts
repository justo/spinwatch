import { describe, expect, test } from 'bun:test';
import { finishWakeAttribution, insertWake, openMemoryDb, registerDisk } from '../../db';
import { readRegistry, reconcileScheduledTasks } from '../../db/queries/scheduledTasks';
import { apiRoutes } from '../../routes/api';
import { EventStream } from '../../stream';
import { wakeStreamPayload } from '../loop/util';
import type { IoCaptureGap, IoCaptureResult, IoCaptureRow, TxgSample } from '../probe-client';
import { buildCaptureAttribution, LIKELY_WRITER_LOOKBACK_MS } from './ebpf';

// 22:13:20 UTC. An hourly snapshot task fires at :13; the flush starts at :13:15.
const T = 1_700_000_000;
const ms = (s: number) => s * 1000;
const bracket = { from: ms(T - 10), to: ms(T) };
const SYNC = ms(T - 5);
const tracingOff: IoCaptureGap = { from_ms: ms(T - 60), to_ms: ms(T), stream: 'txg_writers', reason: 'inactive' };

const sync: IoCaptureRow = {
	kind: 'txg_sync',
	pool: 'tank',
	txg: 41,
	first_ms: SYNC,
	last_ms: SYNC,
	mono_us: 5_000_000,
};
const proc = (comm: string, pid: number) => ({ pid, start: '100', comm, cmdline: `${comm} --foreground` });
const write = (comm: string, pid: number, at: number, extras: Partial<IoCaptureRow> = {}): IoCaptureRow => ({
	kind: 'activity',
	op: 'write',
	pool: 'tank',
	dataset: 'tank/share',
	first_ms: at,
	last_ms: at,
	count: 3,
	proc: proc(comm, pid),
	...extras,
});
const verified = (comm: string, pid: number): IoCaptureRow => ({
	kind: 'txg_writer',
	pool: 'tank',
	dataset: 'tank/share',
	txg: 41,
	verified: true,
	first_ms: ms(T - 7),
	last_ms: ms(T - 7),
	proc: proc(comm, pid),
});
const kstat = (extras: Partial<TxgSample> = {}): TxgSample => ({
	pool: 'tank',
	txg: 41,
	nwritten: 4096,
	ndirty: 64,
	birth_ms: ms(T - 9),
	at: new Date(ms(T)).toISOString(),
	...extras,
});

type Opts = {
	gaps?: IoCaptureGap[];
	txg?: Partial<TxgSample>;
	feed?: Partial<IoCaptureResult>;
	final?: boolean;
	zvols?: boolean;
};
function capture(rows: IoCaptureRow[], { gaps = [tracingOff], txg, feed, final = false, zvols = false }: Opts = {}) {
	return buildCaptureAttribution(
		{
			rows: [sync, ...rows],
			next_seq: 1,
			dropped: 0,
			from_ms: ms(T - 60),
			through_ms: bracket.to,
			gaps,
			...feed,
		},
		'tank',
		bracket,
		{ pool: 'tank', written: [kstat(txg)], idle: [] },
		true,
		false,
		{ from: ms(T - 300), untracked: false, final, zvols },
	);
}
const summary = (r: ReturnType<typeof capture>) =>
	r.attrs.map(a => [a.source, a.process_name, a.is_primary ?? false, a.relation ?? null]);

describe('a buffered write with enhanced tracing off names its likely writers', () => {
	test('one writer before the flush is the likely actor; the flush stays as evidence', () => {
		const result = capture([write('smbd', 2, ms(T - 7))]);
		expect(result.status).toBe('confirmed');
		expect(result.retry).toBe(false);
		expect(summary(result)).toEqual([
			['txg_candidate', 'smbd', true, null],
			['txg', 'ZFS txg sync', false, 'flush'],
		]);
		const [writer, flush] = result.attrs;
		expect(writer).toMatchObject({
			pool: 'tank',
			dataset: 'tank/share',
			confidence: 'low',
			write_count: 3,
			read_count: 0,
			first_event_at: T - 7,
			last_event_at: T - 7,
			detail: 'Wrote to tank/share before TXG 41 flushed · membership not verified',
		});
		expect(writer!.detail).not.toMatch(/verified writer/i);
		expect(writer!.identity).toMatchObject({ process: 'smbd' });
		expect(flush!.detail).toContain('writer capture incomplete');
	});

	test('the first write wins across drains even when another writer writes more and finishes later', () => {
		const rows = [
			write('smbd', 2, SYNC - 10),
			write('restic', 3, SYNC - 99, { last_ms: SYNC, count: 100 }),
			write('smbd', 2, SYNC - 100),
		];
		for (const order of [rows, [...rows].reverse()]) {
			const result = capture(order);
			expect(summary(result)).toEqual([
				['txg_candidate', 'smbd', true, null],
				['txg_candidate', 'restic', false, 'tie'],
				['txg', 'ZFS txg sync', false, 'flush'],
			]);
			expect(result.attrs[0]?.write_count).toBe(6);
		}
	});

	test('a slow verified call is ordered by its logical write and can still match its session', () => {
		const slow = { ...verified('smbd', 2), first_ms: SYNC + 1, last_ms: SYNC + 1 };
		const result = capture([verified('restic', 3), slow, write('smbd', 2, ms(T - 8))]);
		expect(summary(result)).toEqual([
			['txg_writer', 'smbd', true, null],
			['txg_writer', 'restic', false, 'tie'],
			['txg', 'ZFS txg sync', false, 'flush'],
		]);
		expect(result.attrs[0]).toMatchObject({ first_event_at: T - 8, write_count: 1 });
		const otherInstance = { ...slow, proc: { ...slow.proc!, start: '101' } };
		expect(capture([verified('restic', 3), otherInstance, write('smbd', 2, ms(T - 8))]).attrs[0]?.process_name).toBe(
			'restic',
		);
	});

	test('one writer across several drains and datasets is named once', () => {
		const result = capture([
			write('smbd', 2, ms(T - 8)),
			write('smbd', 2, ms(T - 7)),
			write('smbd', 2, ms(T - 6), { dataset: 'tank/other' }),
		]);
		expect(result.attrs.filter(a => a.is_primary || a.relation === 'tie')).toHaveLength(1);
		expect(result.attrs.find(a => a.is_primary)).toMatchObject({ dataset: 'tank/share', write_count: 6 });
		expect(result.attrs.find(a => a.dataset === 'tank/share')).toMatchObject({
			source: 'txg_candidate',
			write_count: 6,
			first_event_at: T - 8,
			last_event_at: T - 7,
		});
		expect(result.attrs.find(a => a.dataset === 'tank/other')!.relation).toBeUndefined();
	});

	test.each([
		['on another pool', write('rsync', 4, ms(T - 7), { pool: 'pool2', dataset: 'pool2/media' })],
		['on a dataset of another pool', write('rsync', 4, ms(T - 7), { dataset: 'pool2/media' })],
		['with an unresolved dataset', write('rsync', 4, ms(T - 7), { dataset: undefined })],
		['with an empty dataset', write('rsync', 4, ms(T - 7), { dataset: '' })],
		['starting after the flush', write('rsync', 4, SYNC + 1)],
		['last seen before the TXG opened', write('rsync', 4, ms(T - 11))],
		['reading, not writing', write('rsync', 4, ms(T - 7), { op: 'read' })],
		['with no process', write('rsync', 4, ms(T - 7), { proc: undefined })],
	])('a writer %s explains nothing; the evidence supports only the flush', (_, row) => {
		const result = capture([row]);
		expect(summary(result)).toEqual([['txg', 'ZFS txg sync', true, null]]);
		expect(result.attrs[0]!.detail).toBe('txg 41 · 4.0 KiB flushed · writer capture incomplete');
	});

	test('an application reading just before sync and writing during spin-up takes an otherwise unnamed data flush', () => {
		const read = write('smbd', 2, SYNC - 200, { op: 'read' });
		const later = write('smbd', 2, SYNC + 2000);
		const result = capture([later, read]);
		expect(summary(result)).toEqual([
			['txg_candidate', 'smbd', true, null],
			['txg', 'ZFS txg sync', false, 'flush'],
		]);
		expect(result.attrs[0]).toMatchObject({
			first_event_at: T - 3,
			detail: 'Read from tank/share just before TXG 41 flushed and wrote during spin-up',
		});
		expect(capture([later, read, write('restic', 3, SYNC - 20)]).attrs[0]?.process_name).toBe('restic');
		expect(capture([later, read], { gaps: [] }).attrs[0]?.source).toBe('txg');
		expect(capture([later, read], { txg: { ndirty: 0 } }).attrs[0]?.source).toBe('txg');
		for (const rows of [
			[read],
			[later],
			[later, { ...read, first_ms: SYNC + 1, last_ms: SYNC + 1 }],
			[later, { ...read, first_ms: SYNC - 1001, last_ms: SYNC - 1001 }],
			[later, { ...read, proc: { ...read.proc!, start: '101' } }],
			[later, { ...read, dataset: 'tank/other' }],
			[read, write('smbd', 2, bracket.to + 1)],
		])
			expect(capture(rows).attrs[0]?.source).toBe('txg');
	});

	test('a writer still running when the flush starts was active by it', () => {
		const result = capture([write('rsync', 4, ms(T - 6), { last_ms: ms(T - 2) })]);
		expect(result.attrs[0]).toMatchObject({ source: 'txg_candidate', is_primary: true, last_event_at: T - 5 });
	});

	test('without a TXG birth the window is bounded before the flush', () => {
		const inside = write('rsync', 4, SYNC - LIKELY_WRITER_LOOKBACK_MS);
		const outside = write('cp', 5, SYNC - LIKELY_WRITER_LOOKBACK_MS - 1);
		expect(summary(capture([inside, outside], { txg: { birth_ms: undefined } }))).toEqual([
			['txg_candidate', 'rsync', true, null],
			['txg', 'ZFS txg sync', false, 'flush'],
		]);
	});

	test('a metadata sync is never explained by a file write', () => {
		const result = capture([write('smbd', 2, ms(T - 7))], { txg: { ndirty: 0 } });
		expect(summary(result)).toEqual([['txg', 'ZFS metadata sync', true, null]]);
	});

	test('a read miss before the flush still wins by proximity', () => {
		const result = capture([
			{ kind: 'disk_read', pool: 'tank', first_ms: ms(T - 8), last_ms: ms(T - 8), proc: proc('plex', 9) },
			write('smbd', 2, ms(T - 9)),
		]);
		expect(summary(result)).toEqual([['disk_read', 'plex', true, null]]);
	});

	test('tracing on with a verified writer is unchanged and adds no likely writer', () => {
		const result = capture([verified('smbd', 2), write('restic', 3, ms(T - 6))], { gaps: [] });
		expect(summary(result)).toEqual([
			['txg_writer', 'smbd', true, null],
			['txg', 'ZFS txg sync', false, 'flush'],
		]);
		expect(result.attrs[0]).toMatchObject({ confidence: 'high', detail: 'Verified writer in TXG 41' });
	});

	test('a logical writer is used when no verified process was named', () => {
		const result = capture([write('restic', 3, ms(T - 6))], { gaps: [] });
		expect(summary(result)).toEqual([
			['txg_candidate', 'restic', true, null],
			['txg', 'ZFS txg sync', false, 'flush'],
		]);
	});

	test('partial coverage keeps an observed verified writer primary', () => {
		const gaps: IoCaptureGap[] = [{ from_ms: ms(T - 9), to_ms: ms(T - 8), stream: 'txg_writers' }];
		const result = capture([verified('smbd', 2), write('restic', 3, ms(T - 6))], { gaps });
		expect(summary(result)).toEqual([
			['txg_writer', 'smbd', true, null],
			['txg', 'ZFS txg sync', false, 'flush'],
		]);
	});

	test('partial coverage with no verified writer names the likely writers', () => {
		const gaps: IoCaptureGap[] = [{ from_ms: ms(T - 9), to_ms: ms(T - 8), stream: 'txg_writers' }];
		expect(summary(capture([write('restic', 3, ms(T - 6))], { gaps }))).toEqual([
			['txg_candidate', 'restic', true, null],
			['txg', 'ZFS txg sync', false, 'flush'],
		]);
	});

	test('the observed writer stays visible while awaiting verification', () => {
		const rows = [write('restic', 3, ms(T - 6))];
		const feed = { writers_settled_ms: SYNC - 1 };
		const pending = capture(rows, { gaps: [], feed });
		expect(pending.retry).toBe(true);

		const final = capture(rows, { gaps: [], feed, final: true });
		expect(final.retry).toBe(false);
		expect(summary(pending)).toEqual(summary(final));
		expect(summary(final)).toEqual([
			['txg_candidate', 'restic', true, null],
			['txg', 'ZFS txg sync', false, 'flush'],
		]);
	});

	test('a revisit that verifies the writer replaces the likely one', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', serial: 'SERIAL123', pool: 'tank' });
		const likely = capture([write('smbd', 2, ms(T - 7))]);
		const { wakeEventId, wokenAt } = insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: T,
			attributions: likely.attrs,
			attributionStatus: likely.status,
		});
		const exact = capture([verified('smbd', 2)], { gaps: [] });
		expect(finishWakeAttribution(db, wakeEventId, wokenAt, exact.status, exact.attrs, 'confirmed')).toBe(true);
		const sources = db
			.prepare('SELECT source FROM wake_attributions WHERE wake_event_id = ? ORDER BY id')
			.all(wakeEventId) as { source: string }[];
		expect(sources.map(r => r.source)).toEqual(['txg_writer', 'txg']);
	});
});

function setup(rows: IoCaptureRow[], opts: Opts = {}) {
	const db = openMemoryDb();
	registerDisk(db, { device: '/dev/sda', serial: 'SERIAL123', pool: 'tank' });
	reconcileScheduledTasks(
		db,
		readRegistry({
			timezone: 'UTC',
			covered: ['snapshot', 'rsync'],
			tasks: [
				{
					kind: 'snapshot',
					id: 7,
					name: 'hourly',
					datasets: ['tank'],
					schedule: { minute: '13', hour: '*', dom: '*', month: '*', dow: '*' },
				},
				{
					kind: 'rsync',
					id: 8,
					name: 'mirror',
					datasets: ['tank/backups'],
					schedule: { minute: '13', hour: '*', dom: '*', month: '*', dow: '*' },
				},
			],
		})!,
		T - 3600,
	);
	const { attrs, status } = capture(rows, opts);
	const { wakeEventId } = insertWake(db, {
		device: '/dev/sda',
		pool: 'tank',
		woken_at: T,
		attributions: attrs,
		attributionStatus: status,
	});
	const api = apiRoutes(db, new EventStream());
	const get = async <R>(path: string) => (await (await api.request(`http://x${path}`)).json()) as R;
	return { attrs, wakeEventId, get };
}

type Row = Record<string, unknown>;
const range = `from=${T - 600}&to=${T + 600}`;

describe('a likely writer reads the same on every surface, and never as verified', () => {
	test('Events, attributions, activity, Wake Causes and SSE name the likely writer', async () => {
		const { attrs, wakeEventId, get } = setup([write('smbd', 2, ms(T - 7))]);

		const events = await get<Row[]>('/events');
		expect(events).toHaveLength(1);
		const identityId = events[0]!.identity_id;
		expect(identityId).toEqual(expect.any(Number));
		expect(events[0]).toMatchObject({ waker_process: 'smbd', attribution_source: 'txg_candidate', waker_ties: [] });

		const rows = await get<Row[]>(`/events/${wakeEventId}/attributions`);
		expect(rows.map(r => [r.process_name, r.source, r.relation, r.is_primary, r.confidence])).toEqual([
			['smbd', 'txg_candidate', null, 1, 'low'],
			['ZFS txg sync', 'txg', 'flush', 0, 'high'],
		]);

		const activity = await get<Row[]>(`/activity?pool=tank&${range}`);
		expect(activity).toHaveLength(1);
		expect(activity[0]).toMatchObject({
			type: 'wake',
			source: 'txg_candidate',
			process_name: 'smbd',
			identity_id: identityId,
			detail: 'Wrote to tank/share before TXG 41 flushed · membership not verified',
		});

		const causes = await get<{ rows: Row[]; attributed_wakes: number }>(`/stats/causes?${range}`);
		expect(causes.attributed_wakes).toBe(1);
		expect(causes.rows).toEqual([
			expect.objectContaining({ process: 'smbd', source: 'process', wakes: 1, identity_id: identityId }),
		]);

		expect(wakeStreamPayload(wakeEventId, 'tank', T, [], attrs, 'confirmed')).toMatchObject({
			waker_process: 'smbd',
			attribution_source: 'txg_candidate',
			waker_ties: [],
		});
	});

	test('two likely writers are one pool wake, counted once', async () => {
		const { attrs, get } = setup([
			write('smbd', 2, ms(T - 8)),
			write('restic', 3, ms(T - 6), { dataset: 'tank/backups' }),
		]);
		const events = await get<Row[]>('/events');
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ waker_process: 'smbd', attribution_source: 'txg_candidate' });
		expect(events[0]!.waker_ties).toEqual([
			expect.objectContaining({ process_name: 'restic', source: 'txg_candidate' }),
		]);
		expect(await get<Row[]>(`/activity?pool=tank&${range}`)).toMatchObject([
			{ process_name: 'smbd', source: 'txg_candidate' },
		]);
		const causes = await get<{ rows: Row[]; total_wakes: number; attributed_wakes: number }>(`/stats/causes?${range}`);
		expect(causes).toMatchObject({ total_wakes: 1, attributed_wakes: 1 });
		expect(causes.rows.reduce((n, r) => n + (r.wakes as number), 0)).toBe(1);
		expect(wakeStreamPayload(1, 'tank', T, [], attrs, 'confirmed').waker_ties).toEqual([
			expect.objectContaining({ process_name: 'restic', source: 'txg_candidate' }),
		]);
	});

	test('a snapshot task due that minute cannot claim the wake through the flush', async () => {
		const { wakeEventId, get } = setup([write('smbd', 2, ms(T - 7))]);
		const events = await get<Row[]>('/events');
		expect(events[0]!.scheduled).toBeNull();
		const rows = await get<Row[]>(`/events/${wakeEventId}/attributions`);
		expect(rows.map(r => r.scheduled)).toEqual([null, null]);
	});

	test('a task that runs the likely writer still names it', async () => {
		const { get } = setup([write('rsync', 4, ms(T - 7), { dataset: 'tank/backups' })]);
		const events = await get<Row[]>('/events');
		expect(events[0]).toMatchObject({ waker_process: 'rsync', attribution_source: 'txg_candidate' });
		expect(events[0]!.scheduled).toMatchObject({ kind: 'rsync', name: 'mirror' });
	});

	test('a flush with no likely writer is still a txg cause the snapshot task can claim', async () => {
		const { get } = setup([write('rsync', 4, ms(T - 7), { pool: 'pool2', dataset: 'pool2/media' })]);
		const events = await get<Row[]>('/events');
		expect(events[0]).toMatchObject({ waker_process: 'ZFS txg sync', attribution_source: 'txg' });
		expect(events[0]!.scheduled).toMatchObject({ kind: 'snapshot', name: 'hourly' });
	});
});

describe('zvol coverage limits stay in the flush evidence (#677)', () => {
	const flush = ['txg', 'ZFS txg sync', false, 'flush'];

	test('a logical writer takes the wake', () => {
		const result = capture([write('smbd', 2, ms(T - 7))], { zvols: true });
		expect(summary(result)).toEqual([['txg_candidate', 'smbd', true, null], flush]);
		expect(result.attrs[1]!.detail).toBe(
			'txg 41 · 4.0 KiB flushed · writer capture incomplete (zvol writes are not visible)',
		);
	});

	test('a verified writer takes the wake', () => {
		const result = capture([verified('smbd', 2)], { gaps: [], zvols: true });
		expect(summary(result)).toEqual([['txg_writer', 'smbd', true, null], flush]);
		expect(result.attrs[0]).toMatchObject({ confidence: 'medium', detail: 'Verified writer in TXG 41' });
	});

	test('without a file writer the flush stays primary', () => {
		const result = capture([], { gaps: [], zvols: true });
		expect(summary(result)).toEqual([['txg', 'ZFS txg sync', true, null]]);
		expect(result.attrs[0]!.detail).toContain('zvol writes are not visible');
	});

	test('a read miss before the flush is unaffected', () => {
		const read: IoCaptureRow = {
			kind: 'disk_read',
			pool: 'tank',
			first_ms: SYNC - 1,
			last_ms: SYNC - 1,
			proc: proc('plex', 4),
		};
		const result = capture([read, write('smbd', 2, ms(T - 7))], { zvols: true });
		expect(summary(result)).toEqual([['disk_read', 'plex', true, null]]);
	});
});
