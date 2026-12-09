import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { openMemoryDb, registerDisk } from '../db';
import { upsertConfig } from '../db/queries/config';
import type { IdentityEvent } from '../db/queries/identities';
import { apiRoutes } from '../routes/api';
import { EventStream } from '../stream';
import { startPoller } from './loop';
import type { ProbeClient, ProbeEvent } from './probe-client';

type Activity = { read_seconds: number; write_seconds: number; pools: string[] };

const hour = Date.parse('2026-06-09T12:00:00Z') / 1000;
const start = hour - 30;
const mounts = { '/mnt/tank/media': 'tank/media', '/mnt/tank/shared': 'tank/shared', '/mnt/pool2': 'pool2' };
const silent = { debug() {}, info() {}, warn() {}, error() {} };

function event(second: number, facts: Partial<ProbeEvent> = {}): ProbeEvent {
	return {
		process: 'foobar',
		pid: 100,
		path: '/mnt/tank/media/a',
		op: 'read',
		at: new Date((start + second) * 1000).toISOString(),
		...facts,
	};
}

function minute(...sources: Partial<ProbeEvent>[]) {
	return Array.from({ length: 60 }, (_, second) => sources.map(source => event(second, source))).flat();
}

async function setup() {
	const db = openMemoryDb();
	upsertConfig(db, { continuous_sample_interval_seconds: '1', attribution_window_seconds: '20' });
	const drives = [
		{ device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' },
		{ device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL456' },
	];
	const diskIds = drives.map(drive => registerDisk(db, drive, hour - 3600));
	const stream = new EventStream();
	const api = apiRoutes(db, stream);
	const buffer: ProbeEvent[] = [];
	let afterDrain: (() => void) | undefined;
	let awake = false;
	const probe = {
		describe: () => 'fake',
		health: async () => {},
		info: async () => ({ watch_paths: Object.keys(mounts), mount_table: mounts, platform: { state: 'disabled' } }),
		drives: async () => drives.map(d => ({ ...d, state: awake && d.pool === 'tank' ? 'ACTIVE' : 'STANDBY' })),
		pools: async () => [],
		eventsDrain: async (cursor: number) => {
			if (afterDrain) setImmediate(afterDrain);
			return { events: buffer.slice(cursor), next_seq: buffer.length, dropped: 0 };
		},
		eventsQuery: async (at: number, radius: number, paths: string[]) =>
			buffer.filter(e => Math.abs(Date.parse(e.at) / 1000 - at) <= radius && paths.some(p => e.path.startsWith(p))),
		zfsActivity: async () => [],
		zfsTxgs: async () => [],
		zfsSnapshots: async () => [],
		journalEntries: async () => [],
	} as unknown as ProbeClient;
	const poller = startPoller({ db, probe, stream, log: silent, intervalOverrideSeconds: 1 });
	await poller.started;

	async function get<T>(path: string) {
		const response = await api.request(path);
		expect(response.status).toBe(200);
		return (await response.json()) as T;
	}
	return {
		db,
		get,
		async drain(events: ProbeEvent[]) {
			buffer.push(...events);
			setSystemTime(new Date(events.at(-1)!.at));
			await new Promise<void>(resolve => {
				afterDrain = resolve;
			});
			afterDrain = undefined;
		},
		async wake() {
			setSystemTime(new Date((start + 60) * 1000));
			awake = true;
			return new Promise<void>(resolve => {
				const unsubscribe = stream.subscribe(event => {
					if (event !== 'wake') return;
					unsubscribe();
					resolve();
				});
			});
		},
		async detail(process = 'foobar') {
			const identities = await get<{ id: number; process: string }[]>('/identities');
			const members = await Promise.all(
				identities.filter(i => i.process === process).map(i => get<{ activity: Activity }>(`/identities/${i.id}`)),
			);
			const group = await get<{ activity: Activity }>(`/process-groups/${process}`);
			return { members: members.map(m => m.activity), group };
		},
		async disk(pool: 'tank' | 'pool2') {
			const id = diskIds[drives.findIndex(d => d.pool === pool)];
			const io = await get<{ processes: unknown[] }>(`/disks/${id}/io?from=${hour - 3600}&to=${hour + 3600}`);
			return io.processes;
		},
		async close() {
			await poller.stop();
			db.close();
		},
	};
}

let app: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
	setSystemTime(new Date(start * 1000));
	app = await setup();
});
afterEach(async () => {
	await app.close();
	setSystemTime();
});

const counts = (read_seconds: number, write_seconds: number, active_seconds: number) =>
	expect.objectContaining({ name: 'foobar', read_seconds, write_seconds, active_seconds });

test('four PIDs reading for one minute give the identity and the drive 60 read seconds', async () => {
	await app.drain(minute(...[100, 101, 102, 103].map(pid => ({ pid }))));
	expect(await app.get('/identities')).toEqual([
		expect.objectContaining({ process: 'foobar', read_seconds: 60, write_seconds: 0 }),
	]);
	expect(await app.disk('tank')).toEqual([counts(60, 0, 60)]);
	const { members, group } = await app.detail();
	expect(members).toEqual([expect.objectContaining({ read_seconds: 60, write_seconds: 0 })]);
	expect(group.activity).toEqual(expect.objectContaining({ read_seconds: 60 }));
});

test('simultaneous dataset sessions on one pool share 60 read seconds', async () => {
	await app.drain(minute({}, { path: '/mnt/tank/shared/b' }));
	const sessions = await app.get<IdentityEvent[]>('/process-groups/foobar/events');
	expect(sessions.map(s => s.dataset).sort()).toEqual(['tank/media', 'tank/shared']);
	expect(sessions.reduce((n, s) => n + s.readSeconds, 0)).toBe(60);
	expect(await app.disk('tank')).toEqual([counts(60, 0, 60)]);
});

test('both pools get all 60 seconds when an identity reads from them simultaneously', async () => {
	await app.drain(minute({}, { path: '/mnt/pool2/a' }));
	expect(await app.disk('tank')).toEqual([counts(60, 0, 60)]);
	expect(await app.disk('pool2')).toEqual([counts(60, 0, 60)]);
	expect(await app.get('/identities')).toEqual([
		expect.objectContaining({ pools: ['pool2', 'tank'], read_seconds: 120 }),
	]);
});

test('a second split across drains counts once and the next second still counts', async () => {
	await app.drain([event(0), event(1.1)]);
	expect(await app.disk('tank')).toEqual([counts(2, 0, 2)]);
	await app.drain([event(1.9, { pid: 101 }), event(2)]);
	expect(await app.disk('tank')).toEqual([counts(3, 0, 3)]);
});

test('read-only, overlapping and write-only seconds each count once toward active time', async () => {
	await app.drain([event(0), event(1), event(1.5, { op: 'write' }), event(2, { op: 'write' })]);
	expect(await app.disk('tank')).toEqual([counts(2, 2, 3)]);
});

test('a clock step back counts the earlier seconds once and never twice', async () => {
	await app.drain([event(3)]);
	await app.drain([event(1)]);
	expect(await app.disk('tank')).toEqual([counts(2, 0, 2)]);
	await app.drain([event(3, { pid: 101 }), event(1, { pid: 101 })]);
	expect(await app.disk('tank')).toEqual([counts(2, 0, 2)]);
});

test('same name and cgroup with different command lines merge into one identity of 60 seconds', async () => {
	const cgroup_path = '/system.slice/foo.service';
	await app.drain(
		minute({ cgroup_path, command_line: 'foobar --a' }, { pid: 101, cgroup_path, command_line: 'foobar --b' }),
	);
	expect(await app.get('/identities')).toEqual([expect.objectContaining({ process: 'foobar', read_seconds: 60 })]);
	expect(await app.disk('tank')).toEqual([counts(60, 0, 60)]);
	const { members, group } = await app.detail();
	expect(members).toHaveLength(1);
	expect(group.activity).toEqual(expect.objectContaining({ read_seconds: 60 }));
});

async function expectTwoMembers(first: Partial<ProbeEvent>, second: Partial<ProbeEvent>) {
	await app.drain(minute(first, { pid: 101, ...second }));
	expect(await app.get('/identities')).toEqual([
		expect.objectContaining({ process: 'foobar', read_seconds: 60 }),
		expect.objectContaining({ process: 'foobar', read_seconds: 60 }),
	]);
	expect(await app.get('/process-groups')).toEqual([
		expect.objectContaining({ name: 'foobar', members: 2, read_seconds: 120 }),
	]);
	expect(await app.disk('tank')).toEqual([counts(60, 0, 60), counts(60, 0, 60)]);
	const { members, group } = await app.detail();
	expect(members.map(m => m.read_seconds)).toEqual([60, 60]);
	expect(group.activity.read_seconds).toBe(120);
}

test('the processes-by-name list sums two containers reading for the same 60 seconds', async () => {
	await expectTwoMembers({ container_id: 'abc123' }, { container_id: 'def456' });
});

test('same-name services with different cgroups each retain their 60 read seconds', async () => {
	await expectTwoMembers({ cgroup_path: '/system.slice/foo.service' }, { cgroup_path: '/system.slice/bar.service' });
});

test('a wake sees the 20 sampled seconds preceding it without adding them again to continuous activity', async () => {
	await app.drain(minute({}, { pid: 101 }, { op: 'write' }, { pid: 101, op: 'write' }));
	await app.wake();
	const wakes = await app.get<{ id: number }[]>('/events');
	expect(wakes).toHaveLength(1);
	expect(await app.get(`/events/${wakes[0]!.id}/attributions`)).toEqual([
		expect.objectContaining({ source: 'file', read_seconds: 20, write_seconds: 20 }),
	]);
	expect(await app.get('/identities')).toEqual([
		expect.objectContaining({ wakes: 1, read_seconds: 60, write_seconds: 60 }),
	]);
	expect(await app.disk('tank')).toEqual([counts(60, 60, 60)]);
});

test('a growing session crossing the hour conserves read, write and active seconds in the rollup', async () => {
	const events = minute({}, { op: 'write' });
	await app.drain(events.slice(0, 40));
	await app.drain(events.slice(40));
	const sessions = await app.get<IdentityEvent[]>('/process-groups/foobar/events');
	expect(sessions).toHaveLength(1);
	const session = sessions[0]!;
	expect(session).toMatchObject({ readSeconds: 60, writeSeconds: 60, activeSeconds: 60 });
	const rows = app.db
		.query<{ hour_start: number; read_seconds: number; write_seconds: number; active_seconds: number }, []>(
			'SELECT hour_start, read_seconds, write_seconds, active_seconds FROM io_rollup_hourly ORDER BY hour_start',
		)
		.all();
	expect(rows.map(r => r.hour_start)).toEqual([hour - 3600, hour]);
	for (const [column, total] of [
		['read_seconds', session.readSeconds],
		['write_seconds', session.writeSeconds],
		['active_seconds', session.activeSeconds],
	] as const) {
		expect(rows.every(row => row[column] > 0)).toBe(true);
		expect(Math.round(rows.reduce((n, row) => n + row[column], 0))).toBe(total);
	}
	expect(await app.disk('tank')).toEqual([counts(60, 60, 60)]);
});
