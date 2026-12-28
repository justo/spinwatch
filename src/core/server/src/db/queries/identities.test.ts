import { describe, expect, test } from 'bun:test';
import { type IdentityFields, upsertIdentity } from '../identities';
import {
	finishWakeAttribution,
	flushIoSessions,
	type IoSession,
	insertWake,
	openMemoryDb,
	registerDisk,
	type WakeAttribution,
} from '../index';
import {
	getIdentityActivity,
	getIdentityAudit,
	getIdentityDetail,
	getIdentityEvents,
	getProcessGroupDetail,
	getProcessGroupEvents,
	listIdentities,
	listProcessGroups,
	MAX_IDENTITY_DATASETS,
} from './identities';
import { addSession, HOUR } from '../../ioRollup/rollup';

const NOW = 1_770_000_000;

function fields(p: Partial<IdentityFields> = {}): IdentityFields {
	return {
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
		kbFingerprint: 'fp1',
		...p,
	};
}

// flushIoSessions resolves a session's `identity` through upsertIdentity; these
// tests want the session pinned to an already-known row, so the column is
// written directly once the insert has assigned an id.
function attachSession(db: ReturnType<typeof openMemoryDb>, identityId: number, p: Partial<IoSession> = {}): void {
	const s: IoSession = {
		id: null,
		process_name: 'middlewared',
		container_id: '',
		container_name: '',
		pool: 'tank',
		dataset: null,
		started_at: NOW - 600,
		ended_at: NOW - 500,
		read_count: 3,
		write_count: 1,
		sample_count: 2,
		active_seconds: 100,
		open: false,
		capture_kind: 'ebpf_activity',
		...p,
	};
	flushIoSessions(db, [s]);
	db.prepare('UPDATE io_sessions SET identity_id = ? WHERE id = ?').run(identityId, s.id);
	if (s.capture_kind === 'ebpf_io') return;
	db.exec('DELETE FROM io_rollup_hourly WHERE identity_id IS NULL');
	addSession(db, { ...s, identity_id: identityId });
}

describe('getIdentityDetail', () => {
	test('returns null for an unknown id', () => {
		expect(getIdentityDetail(openMemoryDb(), 999)).toBeNull();
	});

	test('returns the stored row verbatim', () => {
		const db = openMemoryDb();
		const id = upsertIdentity(db, fields(), NOW);

		const detail = getIdentityDetail(db, id)!;
		expect(detail.identity.id).toBe(id);
		expect(detail.identity.command_line).toBe('/usr/bin/python3 /usr/local/bin/middlewared');
		expect(detail.identity.raw_process).toBe('asyncio_loop');
		expect(detail.identity.process).toBe('middlewared');
		expect(detail.identity.known_cause).toBe('truenas-middlewared');
	});

	test('an identity with no activity reports zeroes, not nulls', () => {
		const db = openMemoryDb();
		const id = upsertIdentity(db, fields(), NOW);
		const { activity } = getIdentityDetail(db, id)!;
		expect(activity).toMatchObject({ sessions: 0, wakes: 0, reads: 0, writes: 0, pools: [] });
		expect(activity.firstActivityAt).toBeNull();
		expect(activity.lastActivityAt).toBeNull();
	});
});

describe('getIdentityActivity', () => {
	const hourOf = (t: number) => Math.floor(t / HOUR) * HOUR;

	test('dates activity whose sessions are gone, to the hour it began', () => {
		const db = openMemoryDb();
		const id = upsertIdentity(db, fields(), NOW);
		const old = NOW - 60 * 86_400;
		attachSession(db, id, { started_at: old, ended_at: old + 100 });
		attachSession(db, id, { started_at: NOW - 300, ended_at: NOW - 200 });
		db.exec(`DELETE FROM io_sessions WHERE started_at = ${old}`);
		expect(getIdentityActivity(db, id)).toMatchObject({
			sessions: 2,
			firstActivityAt: hourOf(old),
			lastActivityAt: NOW - 200,
		});

		db.exec('DELETE FROM io_sessions');
		db.exec(`DELETE FROM io_rollup_hourly WHERE hour_start > ${old}`);
		expect(getIdentityActivity(db, id)).toMatchObject({
			sessions: 1,
			firstActivityAt: hourOf(old),
			lastActivityAt: old + 100,
		});
	});

	test('totals sessions and their IO', () => {
		const db = openMemoryDb();
		const id = upsertIdentity(db, fields(), NOW);
		attachSession(db, id, { started_at: NOW - 900, ended_at: NOW - 800, read_count: 3, write_count: 1 });
		attachSession(db, id, { started_at: NOW - 300, ended_at: NOW - 200, read_count: 5, write_count: 2 });

		const a = getIdentityActivity(db, id);
		expect(a.sessions).toBe(2);
		expect(a.reads).toBe(8);
		expect(a.writes).toBe(3);
		expect(a.firstActivityAt).toBe(NOW - 900);
		expect(a.lastActivityAt).toBe(NOW - 200);
	});

	test('counts distinct wake events, not attribution rows', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const f = fields();

		// One wake, two attribution rows on the same identity — a process that both
		// read and wrote in the window. That is one wake caused, not two.
		insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: NOW - 100,
			attributions: [
				{
					source: 'disk_read',
					process_name: 'middlewared',
					read_count: 1,
					write_count: 0,
					first_event_at: NOW - 101,
					last_event_at: NOW - 101,
					confidence: 'high',
					pool: 'tank',
					identity: f,
					is_primary: true,
				},
				{
					source: 'disk_read',
					process_name: 'middlewared',
					read_count: 0,
					write_count: 1,
					first_event_at: NOW - 100,
					last_event_at: NOW - 100,
					confidence: 'high',
					pool: 'tank',
					identity: f,
				},
			],
		});

		const id = upsertIdentity(db, f, NOW);
		expect(getIdentityActivity(db, id).wakes).toBe(1);
	});

	test('spans sessions and wakes when an identity has both', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const f = fields();
		insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: NOW - 50,
			attributions: [
				{
					source: 'disk_read',
					process_name: 'middlewared',
					read_count: 0,
					write_count: 1,
					first_event_at: NOW - 60,
					last_event_at: NOW - 40,
					is_primary: true,
					confidence: 'high',
					pool: 'tank',
					identity: f,
				},
			],
		});
		const id = upsertIdentity(db, f, NOW);
		attachSession(db, id, { started_at: NOW - 5000, ended_at: NOW - 4900 });

		const a = getIdentityActivity(db, id);
		// The session starts earliest and the wake ends latest, so the bounds have
		// to come from different sides.
		expect(a.firstActivityAt).toBe(NOW - 5000);
		expect(a.lastActivityAt).toBe(NOW - 40);
		expect(a.sessions).toBe(1);
		expect(a.wakes).toBe(1);
	});

	test('lists distinct pools, ignoring blanks', () => {
		const db = openMemoryDb();
		const id = upsertIdentity(db, fields(), NOW);
		attachSession(db, id, { pool: 'tank' });
		attachSession(db, id, { pool: 'tank' });
		attachSession(db, id, { pool: 'pool2' });
		attachSession(db, id, { pool: '' });

		expect(getIdentityActivity(db, id).pools).toEqual(['pool2', 'tank']);
	});

	test('sessions on another identity are not counted', () => {
		const db = openMemoryDb();
		const mine = upsertIdentity(db, fields(), NOW);
		const theirs = upsertIdentity(db, fields({ rawProcess: 'smbd', commandLine: '/usr/sbin/smbd' }), NOW);
		attachSession(db, theirs, { read_count: 99 });

		expect(getIdentityActivity(db, mine)).toMatchObject({ sessions: 0, reads: 0 });
	});
});

describe('getIdentityAudit', () => {
	type AuditRow = {
		identity_id: number;
		at: number;
		run_id?: number | null;
		kb_fingerprint?: string;
		old_cause?: string | null;
		new_cause?: string | null;
		matched_signature?: string | null;
		candidates?: string | null;
		rows_affected?: number;
	};

	function audit(db: ReturnType<typeof openMemoryDb>, row: AuditRow): void {
		db.prepare(
			`INSERT INTO attribution_audit
         (run_id, identity_id, at, kb_fingerprint, old_cause, new_cause,
          matched_signature, candidates, rows_affected)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			row.run_id ?? null,
			row.identity_id,
			row.at,
			row.kb_fingerprint ?? 'fp',
			row.old_cause ?? null,
			row.new_cause ?? null,
			row.matched_signature ?? null,
			row.candidates ?? null,
			row.rows_affected ?? 0,
		);
	}

	test('an identity whose verdict never moved has an empty trail', () => {
		const db = openMemoryDb();
		const id = upsertIdentity(db, fields(), NOW);
		expect(getIdentityAudit(db, id)).toEqual([]);
	});

	test('returns transitions newest-first with the run trigger joined', () => {
		const db = openMemoryDb();
		const id = upsertIdentity(db, fields(), NOW);
		const runId = Number(
			db
				.prepare(
					`INSERT INTO kb_backfill_runs (started_at, trigger, from_fingerprint, to_fingerprint)
           VALUES (?, 'boot', 'fp0', 'fp1')`,
				)
				.run(NOW - 1000).lastInsertRowid,
		);

		audit(db, { identity_id: id, at: NOW - 1000, old_cause: null, new_cause: 'a', run_id: runId });
		audit(db, { identity_id: id, at: NOW - 10, old_cause: 'a', new_cause: 'b', matched_signature: 'cgroup-anchor' });

		const trail = getIdentityAudit(db, id);
		expect(trail.map(t => t.new_cause)).toEqual(['b', 'a']);
		expect(trail[0]!.matched_signature).toBe('cgroup-anchor');
		expect(trail[0]!.trigger).toBeNull();
		expect(trail[1]!.trigger).toBe('boot');
	});

	test('parses the candidates JSON', () => {
		const db = openMemoryDb();
		const id = upsertIdentity(db, fields(), NOW);
		audit(db, {
			identity_id: id,
			at: NOW,
			new_cause: 'a',
			candidates: JSON.stringify([
				{ id: 'a', specificity: 3 },
				{ id: 'b', specificity: 1 },
			]),
		});

		expect(getIdentityAudit(db, id)[0]!.candidates).toEqual([
			{ id: 'a', specificity: 3 },
			{ id: 'b', specificity: 1 },
		]);
	});

	test('a malformed candidates column degrades to empty rather than throwing', () => {
		// The panel must survive a bad audit row; losing one runner-up list is a
		// far better outcome than a detail view that cannot open at all.
		const db = openMemoryDb();
		const id = upsertIdentity(db, fields(), NOW);
		audit(db, { identity_id: id, at: NOW, new_cause: 'a', candidates: 'not json' });
		expect(getIdentityAudit(db, id)[0]!.candidates).toEqual([]);
	});

	test('another identity’s transitions are not returned', () => {
		const db = openMemoryDb();
		const mine = upsertIdentity(db, fields(), NOW);
		const theirs = upsertIdentity(db, fields({ rawProcess: 'smbd' }), NOW);
		audit(db, { identity_id: theirs, at: NOW, new_cause: 'x' });
		expect(getIdentityAudit(db, mine)).toEqual([]);
	});
});

// #235 — joined through the dataset, not the identity.
describe('listIdentities', () => {
	test('lists every identity with the totals its detail page shows, most wakes first', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const quiet = upsertIdentity(db, fields({ rawProcess: 'rsync', process: 'rsync', knownCause: null }), NOW);
		attachSession(db, quiet, { pool: 'pool2', read_count: 4, write_count: 0 });
		const f = fields();
		insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: NOW - 100,
			attributions: [
				{
					source: 'disk_read',
					process_name: 'middlewared',
					read_count: 1,
					write_count: 0,
					first_event_at: NOW - 101,
					last_event_at: NOW - 101,
					confidence: 'high',
					pool: 'tank',
					identity: f,
					is_primary: true,
				},
			],
		});
		const busy = upsertIdentity(db, f, NOW);
		attachSession(db, busy, { read_count: 2, write_count: 3 });
		const idle = upsertIdentity(db, fields({ rawProcess: 'smbd', process: 'smbd' }), NOW);

		const rows = listIdentities(db);
		expect(rows.map(r => r.id)).toEqual([busy, quiet, idle]);
		for (const r of rows) {
			const a = getIdentityActivity(db, r.id);
			expect([r.wakes, r.sessions, r.reads, r.writes, r.pools]).toEqual([
				a.wakes,
				a.sessions,
				a.reads,
				a.writes,
				a.pools,
			]);
		}
		expect(rows[0]!.wakes).toBe(1);
		expect(rows[2]).toMatchObject({ wakes: 0, sessions: 0, reads: 0, writes: 0, pools: [] });
	});
});

describe('process groups (#573)', () => {
	// Two Samba children, one per client: distinct identities listed under one name.
	function twoClients() {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const smb = (addr: string, uid: number): IdentityFields =>
			fields({
				rawProcess: `smbd[${addr}]`,
				commandLine: `client [${addr}]`,
				userId: uid,
				process: 'smbd',
				knownCause: 'samba-smbd',
			});
		const a = smb('10.0.0.5', 1000);
		const b = smb('10.0.0.6', 1001);
		const attr = (identity: IdentityFields, primary: boolean) => ({
			is_primary: primary,
			relation: primary ? null : ('tie' as const),
			process_name: 'smbd',
			read_count: 1,
			write_count: 0,
			first_event_at: NOW - 101,
			last_event_at: NOW - 101,
			confidence: 'high' as const,
			pool: 'tank',
			source: 'disk_read' as const,
			identity,
		});
		insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: NOW - 100,
			attributions: [attr(a, true), attr(b, false)],
		});
		insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: NOW - 50, attributions: [attr(a, true)] });
		const ia = upsertIdentity(db, a, NOW);
		const ib = upsertIdentity(db, b, NOW);
		attachSession(db, ia, { read_count: 2, write_count: 1, dataset: 'tank/a' });
		attachSession(db, ib, { read_count: 5, write_count: 0, dataset: 'tank/b', started_at: NOW - 400 });
		upsertIdentity(db, fields(), NOW);
		return { db, ia, ib };
	}

	test('the list has one row per name, and a wake with two readers counts once', () => {
		const { db } = twoClients();
		const smbd = listProcessGroups(db).find(g => g.name === 'smbd')!;
		expect(smbd).toMatchObject({ members: 2, wakes: 2, sessions: 2, reads: 7, writes: 1, pools: ['tank'] });
		expect(smbd.raw_processes.sort()).toEqual(['smbd[10.0.0.5]', 'smbd[10.0.0.6]']);
		expect(smbd.known_causes).toEqual(['samba-smbd']);
		expect(listProcessGroups(db).map(g => g.name)).toEqual(['smbd', 'middlewared']);
	});

	test('detail aggregates activity and lists each member', () => {
		const { db, ia, ib } = twoClients();
		const d = getProcessGroupDetail(db, 'smbd')!;
		expect(d.members.map(m => m.id).sort()).toEqual([ia, ib].sort());
		expect(d.members.map(m => m.command_line).sort()).toEqual(['client [10.0.0.5]', 'client [10.0.0.6]']);
		expect(d.activity).toMatchObject({ wakes: 2, sessions: 2, reads: 7, writes: 1 });
		expect(getProcessGroupDetail(db, 'nope')).toBeNull();
	});

	test('events merge across members, newest first, naming their member', () => {
		const { db, ia, ib } = twoClients();
		const ev = getProcessGroupEvents(db, 'smbd', 10);
		expect(ev.map(e => e.identityId)).toEqual([ib, ia]);
	});

	test('events that start together keep their recorded order, whatever their pool', () => {
		const db = openMemoryDb();
		const id = upsertIdentity(db, fields(), NOW);
		for (const pool of ['tank', 'pool2', 'tank']) attachSession(db, id, { pool });
		for (const read of [() => getIdentityEvents(db, id, 2), () => getProcessGroupEvents(db, 'middlewared', 2)]) {
			expect(read().map(e => [e.id, e.pool])).toEqual([
				[1, 'tank'],
				[2, 'pool2'],
			]);
		}
	});

	test('an identity reports how many share its name', () => {
		const { db, ia } = twoClients();
		expect(getIdentityDetail(db, ia)!.groupSize).toBe(2);
	});
});

describe('process groups over a window', () => {
	const HOUR = 3600;
	const T = Math.floor(NOW / HOUR) * HOUR;

	function seeded() {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const old = fields({ rawProcess: 'rsync', process: 'rsync', knownCause: null });
		const recent = fields({ rawProcess: 'smbd', process: 'smbd', knownCause: null });
		const wake = (at: number, identity: IdentityFields) =>
			insertWake(db, {
				device: '/dev/sda',
				pool: 'tank',
				woken_at: at,
				attributions: [
					{
						source: 'disk_read',
						process_name: identity.process,
						read_count: 1,
						write_count: 0,
						first_event_at: at,
						last_event_at: at,
						confidence: 'high',
						pool: 'tank',
						identity,
						is_primary: true,
					},
				],
			});
		wake(T - 10 * HOUR, old);
		wake(T - 10 * HOUR + 60, recent);
		wake(T, recent);
		const rsync = upsertIdentity(db, old, NOW);
		attachSession(db, rsync, { pool: 'pool2', started_at: T - 10 * HOUR, ended_at: T - 10 * HOUR + 60 });
		// Six hours at 100 reads an hour, the last of them starting at T.
		attachSession(db, upsertIdentity(db, recent, NOW), {
			started_at: T - 5 * HOUR,
			ended_at: T + HOUR,
			read_count: 600,
			write_count: 60,
		});
		return db;
	}
	const list = (db: ReturnType<typeof openMemoryDb>, from: number, to: number) =>
		listProcessGroups(db, { from, to }).map(g => [g.name, g.wakes, g.sessions, g.reads, g.writes, g.pools]);

	test('lists only what was active, with the wakes and IO that fall inside', () => {
		const db = seeded();
		expect(list(db, T - 2 * HOUR, T + HOUR)).toEqual([['smbd', 1, 0, 300, 30, ['tank']]]);
		expect(list(db, T - 11 * HOUR, T - 9 * HOUR)).toEqual([
			['smbd', 1, 0, 0, 0, ['tank']],
			['rsync', 1, 1, 3, 1, ['pool2', 'tank']],
		]);
		expect(list(db, T + 2 * HOUR, T + 3 * HOUR)).toEqual([]);
	});

	test('an hour cut by either end gives its share, and the end is exclusive', () => {
		const db = seeded();
		expect(list(db, T - HOUR / 2, T + HOUR / 4)).toEqual([['smbd', 1, 0, 75, 8, ['tank']]]);
		expect(list(db, T - HOUR, T)).toEqual([['smbd', 0, 0, 100, 10, ['tank']]]);
	});

	test('counts outlive the pruned sessions, and match the process page', () => {
		const db = seeded();
		const before = listProcessGroups(db);
		db.exec('DELETE FROM io_sessions');
		expect(listProcessGroups(db)).toEqual(before);
		for (const g of before) {
			const { wakes, sessions, reads, writes, pools } = getProcessGroupDetail(db, g.name)!.activity;
			expect({ wakes, sessions, reads, writes, pools }).toEqual({
				wakes: g.wakes,
				sessions: g.sessions,
				reads: g.reads,
				writes: g.writes,
				pools: g.pools,
			});
		}
		expect(before.find(g => g.name === 'smbd')).toMatchObject({ sessions: 1, reads: 600, writes: 60 });
	});
});

describe('wake counts credit only the primary cause', () => {
	const writer = (name: string, primary: boolean, at: number, command = `/usr/bin/${name}`): WakeAttribution => ({
		source: 'txg_writer',
		process_name: name,
		read_count: 0,
		write_count: 1,
		first_event_at: at,
		last_event_at: at,
		confidence: 'high',
		pool: 'tank',
		is_primary: primary,
		relation: primary ? null : 'tie',
		identity: fields({ rawProcess: name, process: name, commandLine: command, knownCause: null }),
	});
	const flush: WakeAttribution = {
		source: 'txg',
		process_name: 'ZFS txg sync',
		read_count: 0,
		write_count: 0,
		first_event_at: NOW - 98,
		last_event_at: NOW - 98,
		confidence: 'high',
		pool: 'tank',
		is_primary: false,
		relation: 'flush',
	};
	const wake = (db: ReturnType<typeof openMemoryDb>, attributions: WakeAttribution[]) => {
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		return insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: NOW - 90,
			attributions,
			attributionStatus: 'confirmed',
		});
	};
	const idOf = (db: ReturnType<typeof openMemoryDb>, a: WakeAttribution) => upsertIdentity(db, a.identity!, NOW);

	test('a co-writer under another name is not credited, but keeps its pool and activity', () => {
		const db = openMemoryDb();
		const first = writer('app1', true, NOW - 100);
		const second = writer('app2', false, NOW - 99);
		wake(db, [first, second, flush]);

		expect(listProcessGroups(db).map(g => [g.name, g.wakes, g.pools])).toEqual([
			['app1', 1, ['tank']],
			['app2', 0, ['tank']],
		]);
		expect(listIdentities(db).map(r => [r.process, r.wakes, r.pools])).toEqual([
			['app1', 1, ['tank']],
			['app2', 0, ['tank']],
		]);
		const tied = { wakes: 0, pools: ['tank'], firstActivityAt: NOW - 99, lastActivityAt: NOW - 99 };
		expect(getIdentityDetail(db, idOf(db, second))!.activity).toMatchObject(tied);
		expect(getProcessGroupDetail(db, 'app2')!.activity).toMatchObject(tied);
		expect(getIdentityDetail(db, idOf(db, first))!.activity.wakes).toBe(1);
		expect(getProcessGroupDetail(db, 'app1')!.activity.wakes).toBe(1);
	});

	test('two identities under one name share one wake, credited to the primary member', () => {
		const db = openMemoryDb();
		const first = writer('app', true, NOW - 100, '/usr/bin/app --one');
		const second = writer('app', false, NOW - 99, '/usr/bin/python3 /opt/two.py');
		first.identity!.userId = 1000;
		second.identity!.userId = 1001;
		wake(db, [first, second, flush]);
		const [a, b] = [idOf(db, first), idOf(db, second)];
		expect(a).not.toBe(b);

		expect(listProcessGroups(db)).toMatchObject([{ name: 'app', members: 2, wakes: 1 }]);
		const detail = getProcessGroupDetail(db, 'app')!;
		expect(detail.members.map(m => [m.id, m.wakes])).toEqual([
			[a, 1],
			[b, 0],
		]);
		expect(detail.activity).toMatchObject({ wakes: 1, firstActivityAt: NOW - 100, lastActivityAt: NOW - 99 });
		expect(getIdentityDetail(db, a)!.activity.wakes).toBe(1);
		expect(getIdentityDetail(db, b)!.activity.wakes).toBe(0);
	});

	for (const [label, firstName, secondName] of [
		['different names', 'app1', 'app2'],
		['one name', 'app', 'app'],
	] as const) {
		test(`a late correction moves the wake to the new primary (${label})`, () => {
			const db = openMemoryDb();
			const early = writer(firstName, false, NOW - 100, '/usr/bin/early');
			const late = writer(secondName, true, NOW - 99, '/usr/bin/late');
			early.identity!.userId = 1000;
			late.identity!.userId = 1001;
			const { wakeEventId, wokenAt } = wake(db, [late, flush]);
			const [a, b] = [idOf(db, early), idOf(db, late)];
			expect(a).not.toBe(b);
			expect(getIdentityActivity(db, b).wakes).toBe(1);

			const corrected = [
				{ ...early, is_primary: true, relation: null },
				{ ...late, is_primary: false, relation: 'tie' as const },
				flush,
			];
			expect(finishWakeAttribution(db, wakeEventId, wokenAt, 'confirmed', corrected, 'confirmed')).toBe(true);

			expect(listIdentities(db).map(r => [r.id, r.wakes])).toEqual([
				[a, 1],
				[b, 0],
			]);
			expect(getIdentityDetail(db, a)!.activity.wakes).toBe(1);
			expect(getIdentityDetail(db, b)!.activity).toMatchObject({ wakes: 0, pools: ['tank'] });
			const groups = listProcessGroups(db).map(g => [g.name, g.wakes]);
			expect(groups).toEqual(
				firstName === secondName
					? [[firstName, 1]]
					: [
							[firstName, 1],
							[secondName, 0],
						],
			);
			for (const [name, wakes] of groups) {
				expect(getProcessGroupDetail(db, String(name))!.activity.wakes).toBe(Number(wakes));
			}
		});
	}
});

// Every physical run has a read or write count, so leaving one in would show in these totals.
describe('physical runs stay out of every total', () => {
	function mixed() {
		const db = openMemoryDb();
		const name = { process: 'reader-app', knownCause: null };
		const both = upsertIdentity(db, fields({ ...name, rawProcess: 'reader-a' }), NOW);
		const silent = upsertIdentity(db, fields({ ...name, rawProcess: 'reader-b' }), NOW);
		const physicalOnly = upsertIdentity(db, fields({ ...name, rawProcess: 'reader-c' }), NOW);
		const physical = { capture_kind: 'ebpf_io' as const, pool: 'pool2', dataset: null };
		attachSession(db, both, {
			read_count: 2,
			write_count: 3,
			dataset: 'tank/a',
			pendingDatasets: new Map([['tank/a', NOW - 500]]),
		});
		attachSession(db, both, { ...physical, read_count: 40, write_count: 0, started_at: NOW - 9000, ended_at: NOW });
		attachSession(db, silent, { read_count: 0, write_count: 0 });
		attachSession(db, physicalOnly, { ...physical, read_count: 0, write_count: 7 });
		attachSession(db, physicalOnly, { ...physical, read_count: 5, write_count: 0 });
		return { db, both, silent, physicalOnly };
	}

	const none = { wakes: 0, sessions: 0, reads: 0, writes: 0, pools: [] };

	test('in the list, where an identity with only physical runs reads zero, not null', () => {
		const { db, both, silent, physicalOnly } = mixed();
		const row = new Map(listIdentities(db).map(r => [r.id, r]));
		expect(row.get(both)).toMatchObject({ wakes: 0, sessions: 1, reads: 2, writes: 3, pools: ['tank'] });
		expect(row.get(silent)).toMatchObject({ wakes: 0, sessions: 1, reads: 0, writes: 0, pools: ['tank'] });
		expect(row.get(physicalOnly)).toMatchObject(none);
		expect(listProcessGroups(db)).toMatchObject([
			{ name: 'reader-app', members: 3, wakes: 0, sessions: 2, reads: 2, writes: 3, pools: ['tank'] },
		]);
	});

	test('in a group and its members', () => {
		const { db, physicalOnly } = mixed();
		const group = getProcessGroupDetail(db, 'reader-app')!;
		expect(group.members).toHaveLength(3);
		expect(group.members.find(m => m.id === physicalOnly)).toMatchObject(none);
		expect(group.activity).toEqual({
			sessions: 2,
			wakes: 0,
			reads: 2,
			writes: 3,
			pools: ['tank'],
			firstActivityAt: NOW - 600,
			lastActivityAt: NOW - 500,
		});
		expect(getProcessGroupEvents(db, 'reader-app', 10)).toHaveLength(2);
	});

	test('on an identity’s own page, datasets included', () => {
		const { db, both, physicalOnly } = mixed();
		expect(getIdentityDetail(db, both)).toMatchObject({ datasets: ['tank/a'], activity: { sessions: 1, reads: 2 } });
		expect(getIdentityDetail(db, physicalOnly)).toMatchObject({
			datasets: [],
			activity: { ...none, firstActivityAt: null, lastActivityAt: null },
		});
	});
});

describe('datasets an identity touched', () => {
	const wakeIn = (identity: IdentityFields, dataset: string | null, at: number) => ({
		process_name: 'rsync',
		read_count: 1,
		write_count: 0,
		first_event_at: at - 1,
		last_event_at: at - 1,
		confidence: 'high' as const,
		pool: 'tank',
		source: 'disk_read' as const,
		dataset,
		identity,
	});

	test('come from sessions and wake attributions, most recent first, each once', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const rsync = fields({ rawProcess: 'rsync', process: 'rsync', commandLine: 'rsync -a', knownCause: null });
		insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: NOW - 100,
			attributions: [wakeIn(rsync, 'tank/c', NOW - 100)],
		});
		insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: NOW - 900,
			attributions: [wakeIn(rsync, null, NOW - 900)],
		});
		const id = upsertIdentity(db, rsync, NOW);
		attachSession(db, id, { dataset: 'tank/a', started_at: NOW - 3000, ended_at: NOW - 2900 });
		attachSession(db, id, { dataset: 'tank/b', started_at: NOW - 700, ended_at: NOW - 600 });
		attachSession(db, id, { dataset: 'tank/a', started_at: NOW - 60, ended_at: NOW - 50 });
		attachSession(db, id, { dataset: '', started_at: NOW - 40, ended_at: NOW - 30 });
		expect(getIdentityDetail(db, id)!.datasets).toEqual(['tank/a', 'tank/c', 'tank/b']);
	});

	test('are empty when no retained row names one, and capped', () => {
		const db = openMemoryDb();
		const idle = upsertIdentity(db, fields({ rawProcess: 'idle', process: 'idle' }), NOW);
		expect(getIdentityDetail(db, idle)!.datasets).toEqual([]);
		const busy = upsertIdentity(db, fields({ rawProcess: 'busy', process: 'busy' }), NOW);
		for (let i = 0; i < MAX_IDENTITY_DATASETS + 3; i++) {
			attachSession(db, busy, { dataset: `tank/d${i}`, started_at: NOW - 1000 + i, ended_at: NOW - 900 + i });
		}
		const datasets = getIdentityDetail(db, busy)!.datasets;
		expect(datasets).toHaveLength(MAX_IDENTITY_DATASETS);
		expect(datasets[0]).toBe(`tank/d${MAX_IDENTITY_DATASETS + 2}`);
	});
});
