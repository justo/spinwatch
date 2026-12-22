import { describe, expect, test } from 'bun:test';
import { flushIoSessions, insertWake, openMemoryDb, registerDisk } from '../../db';
import { readRegistry, reconcileScheduledTasks } from '../../db/queries/scheduledTasks';
import { apiRoutes } from '../../routes/api';
import { EventStream } from '../../stream';
import { wakeStreamPayload } from '../loop/util';
import type { IoCaptureRow } from '../probe-client';
import { buildCaptureAttribution } from './ebpf';

// 22:13:20 UTC. An hourly snapshot task fires at :13, five seconds before the flush.
const T = 1_700_000_000;
const bracket = { from: (T - 10) * 1000, to: T * 1000 };

const writer = (comm: string, pid: number, dataset: string): IoCaptureRow => ({
	kind: 'txg_writer',
	pool: 'tank',
	dataset,
	txg: 41,
	verified: true,
	first_ms: (T - 8) * 1000,
	last_ms: (T - 8) * 1000,
	proc: { pid, start: '100', comm, cmdline: `${comm} --foreground` },
});

function capture(...writers: IoCaptureRow[]) {
	const sync: IoCaptureRow = {
		kind: 'txg_sync',
		pool: 'tank',
		txg: 41,
		first_ms: (T - 5) * 1000,
		last_ms: (T - 5) * 1000,
		mono_us: 5_000_000,
	};
	return buildCaptureAttribution(
		{ rows: [sync, ...writers], next_seq: 1, dropped: 0, from_ms: bracket.from, through_ms: bracket.to, gaps: [] },
		'tank',
		bracket,
		{
			pool: 'tank',
			written: [{ pool: 'tank', txg: 41, nwritten: 4096, ndirty: 64, at: new Date(T * 1000).toISOString() }],
			idle: [],
		},
		true,
		false,
	);
}

function setup(...writers: IoCaptureRow[]) {
	const db = openMemoryDb();
	registerDisk(db, { device: '/dev/sda', serial: 'SERIAL123', pool: 'tank' });
	reconcileScheduledTasks(
		db,
		readRegistry({
			timezone: 'UTC',
			covered: ['snapshot'],
			tasks: [
				{
					kind: 'snapshot',
					id: 7,
					name: 'hourly',
					datasets: ['tank'],
					schedule: { minute: '13', hour: '*', dom: '*', month: '*', dow: '*' },
				},
			],
		})!,
		T - 3600,
	);
	const { attrs, status } = capture(...writers);
	const { wakeEventId } = insertWake(db, {
		device: '/dev/sda',
		pool: 'tank',
		woken_at: T,
		attributions: attrs,
		attributionStatus: status,
	});
	const api = apiRoutes(db, new EventStream());
	const get = async <R>(path: string) => (await (await api.request(`http://x${path}`)).json()) as R;
	return { db, attrs, wakeEventId, get };
}

type Row = Record<string, unknown>;
const range = `from=${T - 600}&to=${T + 600}`;

describe('a verified TXG writer is the actor; its flush is the evidence', () => {
	test('every surface names the same process and the flush stays attached as evidence', async () => {
		const { attrs, wakeEventId, get } = setup(writer('smbd', 2, 'tank/share'));

		const events = await get<Row[]>('/events');
		expect(events).toHaveLength(1);
		const identityId = events[0]!.identity_id;
		expect(identityId).toEqual(expect.any(Number));
		expect(events[0]).toMatchObject({ waker_process: 'smbd', attribution_source: 'txg_writer', scheduled: null });

		const rows = await get<Row[]>(`/events/${wakeEventId}/attributions`);
		expect(rows.map(r => [r.process_name, r.source, r.relation, r.is_primary])).toEqual([
			['smbd', 'txg_writer', null, 1],
			['ZFS txg sync', 'txg', 'flush', 0],
		]);
		expect(rows.map(r => r.scheduled)).toEqual([null, null]);

		const activity = await get<Row[]>(`/activity?pool=tank&${range}`);
		expect(activity).toHaveLength(1);
		expect(activity[0]).toMatchObject({
			type: 'wake',
			source: 'txg_writer',
			process_name: 'smbd',
			identity_id: identityId,
			detail: 'Verified writer in TXG 41',
			scheduled: null,
		});

		const causes = await get<{ rows: Row[]; attributed_wakes: number }>(`/stats/causes?${range}`);
		expect(causes.attributed_wakes).toBe(1);
		expect(causes.rows).toEqual([
			expect.objectContaining({ process: 'smbd', source: 'process', wakes: 1, identity_id: identityId }),
		]);

		expect(wakeStreamPayload(wakeEventId, 'tank', T, [], attrs, 'confirmed')).toMatchObject({
			waker_process: 'smbd',
			attribution_source: 'txg_writer',
			waker_ties: [],
		});
	});

	test('a flush shared by two verified writers is one pool wake naming both', async () => {
		const first = writer('smbd', 2, 'tank/share');
		const second = writer('restic', 3, 'tank/backups');
		second.first_ms = second.last_ms = first.first_ms + 1;
		const { get, db, attrs } = setup(second, first);
		const events = await get<Row[]>('/events');
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			waker_process: 'smbd',
			attribution_source: 'txg_writer',
			waker_ties: [{ process_name: 'restic', source: 'txg_writer' }],
		});

		const detail = 'Verified writer in TXG 41 · Also wrote · restic';
		expect(await get<Row[]>(`/activity?pool=tank&${range}`)).toMatchObject([
			{ type: 'wake', process_name: 'smbd', detail },
		]);

		flushIoSessions(
			db,
			attrs.slice(0, 2).map(a => ({
				id: null,
				identity: a.identity,
				process_name: a.process_name,
				pool: 'tank',
				dataset: a.dataset!,
				container_id: '',
				container_name: '',
				capture_kind: 'ebpf_activity' as const,
				started_at: T - 8,
				ended_at: T + 45,
				open: false,
				read_count: 12,
				write_count: 4,
				sample_count: 3,
				active_seconds: 8,
			})),
		);
		const recorded = await get<Row[]>(`/activity?pool=tank&${range}`);
		expect(recorded).toHaveLength(2);
		expect(recorded.find(r => r.process_name === 'smbd')).toMatchObject({
			type: 'session',
			woke_disk: 1,
			write_count: 4,
			wake_evidence: [{ source: 'txg_writer', detail }],
		});
		expect(recorded.find(r => r.process_name === 'restic')).toMatchObject({ type: 'session', woke_disk: 0 });

		const causes = await get<{ rows: Row[]; attributed_wakes: number; total_wakes: number }>(`/stats/causes?${range}`);
		expect(causes).toMatchObject({ total_wakes: 1, attributed_wakes: 1 });
		expect(causes.rows.reduce((n, r) => n + (r.wakes as number), 0)).toBe(1);
	});

	test('a flush with no verified writer is still a txg cause the snapshot task can claim', async () => {
		const { get, wakeEventId } = setup();
		const events = await get<Row[]>('/events');
		expect(events[0]).toMatchObject({ waker_process: 'ZFS txg sync', attribution_source: 'txg' });
		expect(events[0]!.scheduled).toMatchObject({ kind: 'snapshot', name: 'hourly' });
		const rows = await get<Row[]>(`/events/${wakeEventId}/attributions`);
		expect(rows[0]!.scheduled).toMatchObject({ kind: 'snapshot' });
	});

	test('a containerised writer keeps its container id while the name is unresolved', () => {
		const smbd = writer('smbd', 4120, 'tank/shared');
		smbd.proc = { ...smbd.proc!, container_id: 'fictional-samba', cgroup_path: '/docker/fictional-samba' };
		const primary = capture(smbd).attrs.find(a => a.is_primary);
		expect(primary).toMatchObject({ source: 'txg_writer', container_id: 'fictional-samba' });
		expect(primary!.container_name || null).toBeNull();
	});
});
