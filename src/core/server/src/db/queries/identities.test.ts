import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertWake, flushIoSessions, type IoSession } from '../index';
import { upsertIdentity, type IdentityFields } from '../identities';
import {
	getIdentityDetail,
	getIdentityAudit,
	getIdentityActivity,
	getProcessGroupDetail,
	getProcessGroupEvents,
	listIdentities,
	listProcessGroups,
} from './identities';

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
		samplePath: '/mnt/tank/x',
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
		...p,
	};
	flushIoSessions(db, [s]);
	db.prepare('UPDATE io_sessions SET identity_id = ? WHERE id = ?').run(identityId, s.id);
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
					process_name: 'middlewared',
					read_count: 1,
					write_count: 0,
					first_event_at: NOW - 101,
					last_event_at: NOW - 101,
					confidence: 'high',
					pool: 'tank',
					identity: f,
				},
				{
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
					process_name: 'middlewared',
					read_count: 0,
					write_count: 1,
					first_event_at: NOW - 60,
					last_event_at: NOW - 40,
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
					process_name: 'middlewared',
					read_count: 1,
					write_count: 0,
					first_event_at: NOW - 101,
					last_event_at: NOW - 101,
					confidence: 'high',
					pool: 'tank',
					identity: f,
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
		const attr = (identity: IdentityFields) => ({
			process_name: 'smbd',
			read_count: 1,
			write_count: 0,
			first_event_at: NOW - 101,
			last_event_at: NOW - 101,
			confidence: 'high' as const,
			pool: 'tank',
			identity,
		});
		insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: NOW - 100, attributions: [attr(a), attr(b)] });
		insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: NOW - 50, attributions: [attr(a)] });
		const ia = upsertIdentity(db, a, NOW);
		const ib = upsertIdentity(db, b, NOW);
		attachSession(db, ia, { read_count: 2, write_count: 1, dataset: 'tank/a' });
		attachSession(db, ib, { read_count: 5, write_count: 0, dataset: 'tank/b', started_at: NOW - 400 });
		upsertIdentity(db, fields(), NOW);
		return { db, ia, ib };
	}

	test('the list has one row per name, and a wake both members caused counts once', () => {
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

	test('an identity reports how many share its name', () => {
		const { db, ia } = twoClients();
		expect(getIdentityDetail(db, ia)!.groupSize).toBe(2);
	});
});

describe('capture provenance', () => {
	function seeded() {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const legacy = fields({ rawProcess: 'rsync', process: 'rsync', commandLine: 'rsync -a', knownCause: 'rsync' });
		const fresh = fields({ ...legacy, parentProcess: '', userId: null, runtime: '' });
		const wake = (identity: IdentityFields, source: 'file' | 'disk_read' | 'txg_writer' | 'txg_candidate') => ({
			process_name: 'rsync',
			read_count: 1,
			write_count: 0,
			first_event_at: NOW - 101,
			last_event_at: NOW - 101,
			confidence: 'high' as const,
			pool: 'tank',
			source,
			identity,
		});
		insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: NOW - 100, attributions: [wake(legacy, 'file')] });
		insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: NOW - 50, attributions: [wake(fresh, 'disk_read')] });
		const both = fields({ rawProcess: 'borg', process: 'borg', commandLine: 'borg create' });
		const writer = fields({ rawProcess: 'zfs', process: 'zfs', commandLine: 'zfs snapshot' });
		insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: NOW - 40, attributions: [wake(both, 'file')] });
		insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: NOW - 30,
			attributions: [wake(writer, 'txg_writer')],
		});
		const likely = fields({ rawProcess: 'smbd', process: 'smbd', commandLine: 'smbd -F' });
		insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: NOW - 20,
			attributions: [wake(likely, 'txg_candidate')],
		});
		const ids = {
			legacy: upsertIdentity(db, legacy, NOW),
			fresh: upsertIdentity(db, fresh, NOW),
			activityOnly: upsertIdentity(db, fields({ rawProcess: 'restic', process: 'restic', userId: null }), NOW),
			none: upsertIdentity(db, fields({ rawProcess: 'idle', process: 'idle' }), NOW),
			both: upsertIdentity(db, both, NOW),
			writer: upsertIdentity(db, writer, NOW),
			likely: upsertIdentity(db, likely, NOW),
		};
		attachSession(db, ids.activityOnly, { capture_kind: 'ebpf_activity' });
		attachSession(db, ids.both, { capture_kind: 'ebpf_io' });
		return { db, ids };
	}

	test('each identity says which capture recorded it', () => {
		const { db, ids } = seeded();
		expect(getIdentityDetail(db, ids.legacy)!.captured_by).toEqual(['file_events']);
		expect(getIdentityDetail(db, ids.fresh)!.captured_by).toEqual(['ebpf']);
		expect(getIdentityDetail(db, ids.activityOnly)!.captured_by).toEqual(['ebpf']);
		expect(getIdentityDetail(db, ids.none)!.captured_by).toEqual([]);
		expect(getIdentityDetail(db, ids.both)!.captured_by).toEqual(['file_events', 'ebpf']);
		expect(getIdentityDetail(db, ids.writer)!.captured_by).toEqual(['ebpf']);
		expect(getIdentityDetail(db, ids.likely)!.captured_by).toEqual(['ebpf']);
	});

	test('the identity list agrees with the detail view', () => {
		const { db, ids } = seeded();
		const listed = new Map(listIdentities(db).map(r => [r.id, r.captured_by]));
		for (const id of Object.values(ids)) expect(listed.get(id)).toEqual(getIdentityDetail(db, id)!.captured_by);
	});

	test('one program seen by both backends groups under one name with labelled members', () => {
		const { db, ids } = seeded();
		const members = getProcessGroupDetail(db, 'rsync')!.members;
		const byId = new Map(members.map(m => [m.id, m.captured_by]));
		expect(byId).toEqual(
			new Map([
				[ids.legacy, ['file_events' as const]],
				[ids.fresh, ['ebpf' as const]],
			]),
		);
	});
});
