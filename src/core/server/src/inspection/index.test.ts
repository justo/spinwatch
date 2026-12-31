import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertState, type WakeDiskIo } from '../db';
import { insertPlatterIo } from '../db/queries/platterIo';
import { recordMarker } from '../db/queries/changeMarkers';
import { recordCaptureDrain } from '../db/queries/captureSpans';
import { buildSleepInspection as build } from '.';

const NOW = Math.floor(Date.now() / 1000);
const H = 3600;
const D = 86_400;

type Db = ReturnType<typeof openMemoryDb>;

function member(db: Db, device: string, pool: string, hddStandby: string | null = '30'): number {
	const id = registerDisk(db, { device, pool, serial: device, hdd_standby: hddStandby });
	db.prepare('UPDATE pool_memberships SET joined_at = ? WHERE disk_id = ?').run(NOW - 10 * D, id);
	db.prepare('UPDATE disks SET hdd_standby_changed_at = NULL WHERE id = ?').run(id);
	insertState(db, device, 'ACTIVE', 'spinning', NOW - 10 * D);
	return id;
}

function naps(db: Db, device: string, hoursAgo: number[]): void {
	for (const h of hoursAgo) {
		insertState(db, device, 'STANDBY_Z', 'sleep', NOW - h * H);
		insertState(db, device, 'ACTIVE', 'spinning', NOW - h * H + H);
	}
}

function setup(): Db {
	const db = openMemoryDb();
	db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - 10 * D, NOW);
	db.prepare("INSERT INTO config (key, value) VALUES ('probe_last_contact', ?)").run(String(NOW - 10));
	db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(NOW - 10 * D, NOW);
	return db;
}

const buildSleepInspection = (db: Db, now: number) => build(db, new Map(), now);
const find = <T extends { id: string }>(checks: T[], id: string): T => checks.find(c => c.id === id)!;

describe('buildSleepInspection', () => {
	test('only currently reported drives appear, including at the grace boundary', () => {
		const db = setup();
		const a = member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank', 'ALWAYS ON');
		member(db, '/dev/sdc', 'pool2');
		member(db, '/dev/sdd', '');
		db.prepare('UPDATE disks SET last_seen_at = ?').run(NOW - 151);
		db.prepare('UPDATE disks SET last_seen_at = ? WHERE id = ?').run(NOW - 150, a);
		expect(buildSleepInspection(db, NOW).pools).toMatchObject([{ pool: 'tank', disks: [{ disk_id: a }] }]);
		db.prepare("UPDATE config SET value = '0' WHERE key = 'probe_last_contact'").run();
		// The outage cannot bring a removed member back with an Always On recommendation.
		expect(buildSleepInspection(db, NOW + H).pools).toMatchObject([{ pool: 'tank', disks: [{ disk_id: a }] }]);
	});

	test('links each drive to the recent changes that touched it, newest first (#428)', () => {
		const db = setup();
		const a = member(db, '/dev/sda', 'tank');
		const b = member(db, '/dev/sdb', 'tank');
		const mark = (at: number, scope: Parameters<typeof recordMarker>[1]['scope'], label: string) =>
			recordMarker(db, { at, kind: 'operator', source: 'operator', scope, label });
		mark(NOW - 40 * D, { type: 'system' }, 'too old');
		const pool = mark(NOW - 5 * D, { type: 'pool', pool: 'tank' }, 'pool change');
		const drive = mark(NOW - D, { type: 'drive', disk_id: b, pool: 'tank' }, 'drive change');
		mark(NOW - D, { type: 'pool', pool: 'backup' }, 'elsewhere');

		const [da, db_] = buildSleepInspection(db, NOW).pools[0]!.disks;
		expect(da!.disk_id).toBe(a);
		expect(da!.changes).toEqual([{ marker_id: pool!, at: NOW - 5 * D, label: 'pool change' }]);
		expect(db_!.changes.map(c => c.marker_id)).toEqual([drive!, pool!]);
	});

	test('reports every input for every pool and drive', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		const r = buildSleepInspection(db, NOW);

		const tank = r.pools[0]!;
		expect(tank.pool).toBe('tank');
		expect(tank.checks.map(c => c.id)).toEqual([
			'pool_sleep_share',
			'restart',
			'io_busy',
			'io_awake',
			'placement',
			'configured',
			'initiator',
			'knowledge',
			'atime',
		]);
		expect(find(tank.checks, 'atime')).toMatchObject({ verdict: 'unknown' });
		expect(tank.disks.map(d => d.checks.length)).toEqual([7, 7]);
		expect(tank.disks[0]!.checks.map(c => c.id)).toEqual([
			'sleep',
			'restart',
			'peers',
			'always_on',
			'timer_reset',
			'early_standby',
			'power_config',
		]);
	});

	test('the timer-reset row judges each member from its own platter minutes (#409)', () => {
		const db = setup();
		const quiet = member(db, '/dev/sda', 'tank');
		const busy = member(db, '/dev/sdb', 'tank');
		const alwaysOn = member(db, '/dev/sdc', 'tank', 'ALWAYS ON');
		const rows = [];
		for (let t = Math.ceil((NOW - D) / 60) * 60; t + 60 <= NOW; t += 60) {
			for (const id of [quiet, busy, alwaysOn]) {
				const reads = id === busy && (t / 60) % 5 === 0 ? 4 : 0;
				rows.push({
					bucket_start: t,
					disk_id: id,
					reset: false,
					reads,
					writes: 0,
					sectors_read: reads * 8,
					sectors_written: 0,
					io_ticks: 0,
					sampled_from: t,
					sampled_to: t + 60,
				});
			}
		}
		insertPlatterIo(db, rows);
		const verdicts = buildSleepInspection(db, NOW).pools[0]!.disks.map(d => find(d.checks, 'timer_reset').verdict);
		expect(verdicts).toEqual(['flag', 'none', 'none']);
	});

	test('the knowledge row names the guidance each waking cause carries (#180)', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank');
		const primary = (name: string, source: string, at: number) => {
			const id = db.prepare("INSERT INTO wake_events (woken_at, pool) VALUES (?, 'tank')").run(at).lastInsertRowid;
			db.prepare(
				`INSERT INTO wake_attributions (wake_event_id, process_name, pool, write_count, read_count, first_event_at,
                                        last_event_at, source, is_primary)
         VALUES (?, ?, 'tank', 0, 0, ?, ?, ?, 1)`,
			).run(id, name, at - 5, at - 1, source);
		};
		primary('ZFS snapshot', 'zfs', NOW - 3 * H);
		primary('middlewared', 'journal', NOW - 2 * H);
		primary('zed', 'journal', NOW - H);
		primary('unrecognised-daemon', 'journal', NOW - 4 * H);
		const c = find(buildSleepInspection(db, NOW).pools[0]!.checks, 'knowledge');
		expect(c).toMatchObject({
			summary: '3 of 4 waking causes carry guidance from the knowledge base.',
		});
		expect(c.facts.map(f => f.value)).toEqual([
			'1× · no guidance',
			'1× · ZFS snapshot',
			'1× · TrueNAS middlewared',
			'1× · ZFS event daemon (ZED)',
		]);
	});

	describe('atime insight', () => {
		type Fact = { dataset: string } & Record<string, string>;
		const on = (dataset: string, o: Record<string, string> = {}): Fact => ({
			dataset,
			atime: 'on',
			atime_source: 'local',
			relatime: 'off',
			relatime_source: 'local',
			...o,
		});
		const report = (db: Db, facts: Fact[]) =>
			db.prepare("INSERT INTO config (key, value) VALUES ('dataset_atime', ?)").run(JSON.stringify(facts));
		const atime = (db: Db) => find(buildSleepInspection(db, NOW).pools[0]!.checks, 'atime');
		type Wake = {
			source?: string;
			at?: number;
			pool?: string;
			dataset?: string;
			reads?: number;
			writes?: number;
			session?: boolean;
			also?: string;
		};
		let identities = 0;
		// One wake with its primary cause and the logical session of the program behind it.
		function wake(db: Db, o: Wake = {}): number {
			const { source = 'txg_writer', at = NOW - H, pool = 'tank', reads = 2, writes = 0, session = true } = o;
			const dataset = o.dataset ?? `${pool}/share`;
			const identity = db
				.prepare('INSERT INTO attribution_identities (identity_hash, first_seen, last_seen) VALUES (?, ?, ?)')
				.run(`identity-${++identities}`, at, at).lastInsertRowid;
			const id = db.prepare('INSERT INTO wake_events (woken_at, pool) VALUES (?, ?)').run(at, pool).lastInsertRowid;
			const attribute = db.prepare(
				`INSERT INTO wake_attributions (wake_event_id, process_name, pool, write_count, read_count, first_event_at,
                                        last_event_at, source, is_primary, dataset, identity_id)
         VALUES (?, 'indexer', ?, 1, 0, ?, ?, ?, ?, ?, ?)`,
			);
			attribute.run(id, pool, at - 30, at - 30, source, 1, dataset, identity);
			attribute.run(id, pool, at - 25, at - 25, 'txg', 0, null, null);
			db.prepare(
				`INSERT INTO wake_event_disks (wake_event_id, disk_id, io_sampled, io_reads, io_writes, io_sectors_read)
         SELECT ?, id, 1, 0, 9, 0 FROM disks ORDER BY id LIMIT 1`,
			).run(id);
			if (o.also) attribute.run(id, pool, at - 30, at - 30, o.also, 0, null, null);
			if (session) logical(db, { pool, from: at - 31, to: at - 30, reads, writes, identity: Number(identity) });
			return at;
		}
		function logical(
			db: Db,
			s: { pool?: string; from: number; to: number; reads: number; writes: number; identity?: number; kind?: string },
		) {
			db.prepare(
				`INSERT INTO io_sessions (process_name, pool, started_at, ended_at, read_count, write_count, open,
                                  capture_kind, identity_id)
         VALUES ('indexer', ?, ?, ?, ?, ?, 0, ?, ?)`,
			).run(s.pool ?? 'tank', s.from, s.to, s.reads, s.writes, s.kind ?? 'ebpf_activity', s.identity ?? null);
		}
		function counted(db: Db): string[] {
			return atime(db)
				.facts.filter(f => f.label.startsWith('Access-time wakes'))
				.map(f => `${f.label.split(', ')[1]}: ${f.value}`);
		}
		function withAtimeOn(): Db {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			report(db, [on('tank/share')]);
			return db;
		}

		test('unknown, never a finding, before the probe reports', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			expect(atime(db)).toMatchObject({ verdict: 'unknown', facts: [] });
			expect(atime(db).summary).toContain('not known');
		});

		test('unknown for a pool the probe has not read, while another pool has its answer', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			member(db, '/dev/sdb', 'pool2');
			report(db, [on('pool2', { atime: 'off' })]);
			const row = (pool: string) =>
				find(buildSleepInspection(db, NOW).pools.find(p => p.pool === pool)!.checks, 'atime');
			expect(row('tank')).toMatchObject({ verdict: 'unknown', facts: [] });
			expect(row('tank').summary).toStartWith('Not read yet. ');
			expect(row('pool2')).toMatchObject({ verdict: 'ok', summary: 'atime is off on pool2.' });
		});

		test('atime off everywhere says so, with no finding', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			report(db, [on('tank', { atime: 'off' }), on('tank/media', { atime: 'off', atime_source: 'inherited' })]);
			expect(atime(db)).toMatchObject({ verdict: 'ok', summary: 'atime is off on all 2 mounted datasets.', facts: [] });
		});

		test('a local value is set on the dataset; relatime off flags without any read evidence', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			report(db, [on('tank', { atime: 'off' }), on('tank/media')]);
			const c = atime(db);
			expect(c.verdict).toBe('flag');
			expect(c.summary).toStartWith('atime is on for tank/media, set on this dataset. Reading a file also records');
			expect(c.summary).not.toContain('wakes in the last 7 days');
			expect(c.summary).toEndWith('TrueNAS creates pools with atime off.');
		});

		test('an inherited value names its parent, and datasets inheriting it are one finding', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			const inherit = { atime_source: 'inherited', atime_inherited_from: 'tank/share' };
			report(db, [on('tank/share/a', inherit), on('tank/share/b', inherit)]);
			expect(atime(db).summary).toStartWith(
				'atime is on for tank/share/a and tank/share/b, inherited from tank/share.',
			);

			const db2 = setup();
			member(db2, '/dev/sda', 'tank');
			report(db2, [on('tank/share'), on('tank/share/a', inherit)]);
			expect(atime(db2).summary).toStartWith(
				'atime is on for tank/share, set on this dataset, and inherited by tank/share/a.',
			);
			expect(atime(db2).facts.map(f => f.label)).toEqual(['tank/share', 'tank/share/a']);
		});

		test('datasets on by ZFS default are one finding, since ZFS reports every one as default', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			const byDefault = { atime_source: 'default' };
			report(db, [on('tank', byDefault), on('tank/a', byDefault), on('tank/b', byDefault)]);
			expect(atime(db).summary).toStartWith(
				'atime is on for tank, tank/a and tank/b. Nothing sets it on any of them; it is on by ZFS default. Reading',
			);
		});

		test('children of a received value inherit it in their own sentence', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			const inherit = { atime_source: 'inherited', atime_inherited_from: 'tank/backup' };
			report(db, [on('tank/backup', { atime_source: 'received' }), on('tank/backup/a', inherit)]);
			expect(atime(db).summary).toStartWith(
				'atime is on for tank/backup; it arrived with a replication stream. tank/backup/a inherits it.',
			);
		});

		test('relatime on is the softer line and a lower verdict', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			report(db, [on('tank/media', { relatime: 'on' })]);
			const c = atime(db);
			expect(c.verdict).toBe('info');
			expect(c.remedy).toBeUndefined();
			expect(c.summary).toContain('at most once a day');
			expect(c.summary).not.toContain('served from cache');
		});

		test('a counted wake raises relatime to a warning and names the dataset that sets atime (#711)', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			report(db, [
				on('tank/media', { relatime: 'on' }),
				on('tank/media/photos', { relatime: 'on', atime_source: 'inherited', atime_inherited_from: 'tank/media' }),
				on('tank/share', { relatime: 'on' }),
			]);
			wake(db, { dataset: 'tank/media/photos' });
			const c = atime(db);
			expect(c.verdict).toBe('flag');
			expect(c.remedy?.text).toStartWith('Turn atime off where it is set');
			expect(c.summary).toContain(
				'1 wake of tank in the last 7 days followed access-time updates in tank/media/photos, so the dataset to change is tank/media.',
			);

			wake(db, { at: NOW - 2 * H, dataset: 'tank/share' });
			expect(atime(db).summary).toContain('so the datasets to change are tank/media and tank/share.');
		});

		test('wakes only on datasets where atime is now off do not raise the ones still on', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			report(db, [on('tank/media', { relatime: 'on' }), on('tank/share', { atime: 'off' })]);
			wake(db);
			const c = atime(db);
			expect(c.verdict).toBe('info');
			expect(c.remedy).toBeUndefined();
			expect(c.summary).toContain(
				'followed access-time updates in tank/share, where SpinWatch no longer sees atime on.',
			);

			wake(db, { at: NOW - 2 * H, dataset: 'tank/media' });
			expect(atime(db).verdict).toBe('flag');
			expect(atime(db).summary).toContain('in tank/media and tank/share, so the dataset to change is tank/media.');
		});

		test('a wake counts only when every woken drive measured no reads', () => {
			const db = withAtimeOn();
			member(db, '/dev/sdb', 'tank');
			wake(db);
			// The second woken drive, beside the first one's measured zero.
			const second = (io: Partial<WakeDiskIo> | null) => {
				db.prepare(
					`INSERT OR REPLACE INTO wake_event_disks
             (wake_event_id, disk_id, io_sampled, io_reset, io_reads, io_writes, io_sectors_read)
           SELECT (SELECT id FROM wake_events), MAX(id), ?, ?, ?, ?, ? FROM disks`,
				).run(io ? 1 : 0, io?.reset ? 1 : 0, io?.reads ?? null, io?.writes ?? null, io?.sectors_read ?? null);
				return counted(db);
			};
			const zero = { reads: 0, writes: 9, sectors_read: 0 };
			expect(second(zero)).toEqual(['tank/share: 1']);
			expect(second(null)).toEqual([]);
			expect(second({ reads: 0, writes: 0, sectors_read: 0, reset: true })).toEqual([]);
			expect(second({ ...zero, reads: 1 })).toEqual([]);
			expect(second({ ...zero, sectors_read: 8 })).toEqual([]);
		});

		test('a SMART test beside the flush leaves the wake out; other journal lines do not', () => {
			const db = withAtimeOn();
			wake(db, { also: 'journal' });
			expect(counted(db)).toEqual(['tank/share: 1']);
			db.exec("UPDATE wake_attributions SET process_name = 'SMART test' WHERE source = 'journal'");
			expect(counted(db)).toEqual([]);
		});

		test('counts wakes after a read-only program was the verified writer, per dataset (#711)', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			report(db, [on('tank/share'), on('tank/media')]);
			wake(db);
			wake(db, { at: NOW - 2 * D });
			wake(db, { at: NOW - 3 * D, dataset: 'tank/media' });
			wake(db, { at: NOW - 8 * D });
			wake(db, { pool: 'pool2' });
			const c = atime(db);
			expect(c.summary).toContain(
				'3 wakes of tank in the last 7 days followed access-time updates in tank/share and tank/media. TrueNAS',
			);
			expect(c.facts).toEqual([
				{ label: 'tank/share', value: 'on, set here · relatime off' },
				{ label: 'tank/media', value: 'on, set here · relatime off' },
				{ label: 'Access-time wakes in 7d, tank/share', value: '2' },
				{ label: 'Access-time wakes in 7d, tank/media', value: '1' },
			]);
		});

		test('a wake that began with a disk read is not evidence: it happens with atime on or off', () => {
			const db = withAtimeOn();
			wake(db, { source: 'disk_read' });
			expect(counted(db)).toEqual([]);
			expect(atime(db).summary).not.toContain('in the last 7 days');
		});

		test('wakes from before atime was turned off are still recognised', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			report(db, [on('tank/share', { atime: 'off' })]);
			wake(db);
			expect(atime(db)).toMatchObject({
				verdict: 'ok',
				summary:
					'atime is off on tank/share. 1 wake of tank in the last 7 days followed access-time updates in tank/share.',
			});
			expect(counted(db)).toEqual(['tank/share: 1']);
		});

		test('a writer that made any write call is not counted', () => {
			const db = withAtimeOn();
			wake(db, { writes: 1 });
			wake(db, { at: NOW - 2 * H, reads: 0, writes: 8 });
			expect(counted(db)).toEqual([]);
		});

		test('without a verified writer, or once its session expired, nothing is claimed', () => {
			const db = withAtimeOn();
			wake(db, { source: 'txg' });
			wake(db, { source: 'txg_candidate', at: NOW - 2 * H });
			wake(db, { session: false, at: NOW - 3 * H });
			expect(counted(db)).toEqual([]);
		});

		test('another program writing to the pool by the wake leaves it out; a flush record or another pool does not', () => {
			const near = (o: Partial<Parameters<typeof logical>[1]>, from = -38, to = -36) => {
				const db = withAtimeOn();
				const at = wake(db);
				logical(db, { from: at + from, to: at + to, reads: 0, writes: 3, ...o });
				return counted(db);
			};
			expect(near({})).toEqual([]);
			expect(near({}, -300, -20)).toEqual([]);
			expect(near({}, -60, -41)).toEqual(['tank/share: 1']);
			expect(near({}, 1, 5)).toEqual(['tank/share: 1']);
			expect(near({ pool: 'pool2' })).toEqual(['tank/share: 1']);
			expect(near({ kind: 'ebpf_io' })).toEqual(['tank/share: 1']);
		});

		test('another recorded cause leaves the wake out, but a journal line is only context', () => {
			const db = withAtimeOn();
			wake(db, { also: 'zfs' });
			wake(db, { also: 'disk_read', at: NOW - 2 * H });
			expect(counted(db)).toEqual([]);
			wake(db, { also: 'journal', at: NOW - 3 * H });
			expect(counted(db)).toEqual(['tank/share: 1']);
		});

		test('lost activity around the update could hide a write, so the wake is left out', () => {
			const db = withAtimeOn();
			const at = wake(db);
			const lose = db.prepare('INSERT INTO capture_loss_spans (pool, stream, started_at, last_at) VALUES (?, ?, ?, ?)');
			lose.run('tank', 'reads', at - 35, at - 28);
			lose.run('pool2', 'activity', at - 35, at - 28);
			expect(counted(db)).toEqual(['tank/share: 1']);
			lose.run('tank', 'activity', at - 35, at - 28);
			expect(counted(db)).toEqual([]);
		});

		test('a pool hosting the system dataset gets no finding', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			db.prepare("INSERT INTO config (key, value) VALUES ('pool_placement', ?)").run(
				JSON.stringify([{ kind: 'system_dataset', pool: 'tank', dataset: 'tank/.system', source: 'platform' }]),
			);
			report(db, [on('tank/media')]);
			wake(db);
			const c = atime(db);
			expect(c).toMatchObject({ verdict: 'info', facts: [] });
			expect(c.summary).toContain('system dataset');
		});
	});

	test('the peer check flags the member its pool-mate out-slept, as the rule does', () => {
		const db = setup();
		const sda = member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		naps(db, '/dev/sdb', [30, 20, 10]);
		const disks = buildSleepInspection(db, NOW).pools[0]!.disks;

		const peers = (id: number) => find(disks.find(d => d.disk_id === id)!.checks, 'peers');
		expect(peers(sda).verdict).toBe('flag');
		expect(peers(sda).facts).toContainEqual({ label: '/dev/sdb', value: '3 standby periods' });
		expect(find(disks.find(d => d.disk_id !== sda)!.checks, 'peers').verdict).toBe('ok');
	});

	test('quotes HDD Standby as configured intent and attaches the active alert', () => {
		const db = setup();
		const sda = member(db, '/dev/sda', 'tank', 'ALWAYS ON');
		member(db, '/dev/sdb', 'tank');
		db.prepare(
			"INSERT INTO alerts (key, rule, severity, title, disk_id, pool) VALUES ('standby_disabled:disk:1', 'standby_disabled', 'warn', 'Set never to spin down', ?, 'tank')",
		).run(sda);
		const disk = buildSleepInspection(db, NOW).pools[0]!.disks.find(d => d.disk_id === sda)!;

		const c = find(disk.checks, 'always_on');
		expect(c.verdict).toBe('flag');
		expect(c.facts).toContainEqual({ label: 'Pool-mates', value: '30 min' });
		expect(c.alerts).toEqual([{ title: 'Set never to spin down', severity: 'warn' }]);
	});

	test('the peer check stands aside where the rule does, for an Always On drive', () => {
		const db = setup();
		const sda = member(db, '/dev/sda', 'tank', 'ALWAYS ON');
		member(db, '/dev/sdb', 'tank');
		naps(db, '/dev/sdb', [30, 20, 10]);
		const disk = buildSleepInspection(db, NOW).pools[0]!.disks.find(d => d.disk_id === sda)!;

		expect(find(disk.checks, 'peers').verdict).toBe('info');
		expect(find(disk.checks, 'always_on').verdict).toBe('flag');
	});

	test('a drive asleep through the window reads as asleep, not as its peers failing to sleep', () => {
		const db = setup();
		const sda = member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		insertState(db, '/dev/sda', 'STANDBY_Z', 'sleep', NOW - 3 * D);
		naps(db, '/dev/sdb', [30, 20, 10]);
		const c = find(buildSleepInspection(db, NOW).pools[0]!.disks.find(d => d.disk_id === sda)!.checks, 'peers');

		expect(c.verdict).toBe('ok');
		expect(c.summary).toBe('In standby through the last 2d.');
	});

	test('a pool hosting the system dataset gets no busy flag, as pool_appdata gives none', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank');
		db.prepare("INSERT INTO config (key, value) VALUES ('pool_placement', ?)").run(
			JSON.stringify([{ kind: 'system_dataset', pool: 'tank', dataset: 'tank/.system', source: 'platform' }]),
		);
		db.prepare(
			"INSERT INTO io_sessions (process_name, pool, started_at, ended_at, open, capture_kind, active_seconds) VALUES ('middlewared', 'tank', ?, ?, 0, 'ebpf_activity', 43200)",
		).run(NOW - 12 * H, NOW);
		const checks = buildSleepInspection(db, NOW).pools[0]!.checks;

		expect(find(checks, 'io_busy').verdict).toBe('info');
		expect(find(checks, 'placement').verdict).toBe('flag');
	});

	test('a whole-pool alert shows on each drive row', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank', 'ALWAYS ON');
		member(db, '/dev/sdb', 'tank', 'ALWAYS ON');
		db.prepare(
			"INSERT INTO alerts (key, rule, severity, title, pool) VALUES ('standby_disabled:pool:tank', 'standby_disabled', 'warn', 'tank is set never to spin down', 'tank')",
		).run();
		for (const d of buildSleepInspection(db, NOW).pools[0]!.disks)
			expect(find(d.checks, 'always_on').alerts).toEqual([
				{ title: 'tank is set never to spin down', severity: 'warn' },
			]);
	});

	test('a restart after too few naps is explained, not reported clear', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank');
		naps(db, '/dev/sda', [5 * 24]);
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - 4 * D, NOW);
		const c = find(buildSleepInspection(db, NOW).pools[0]!.disks[0]!.checks, 'restart');

		expect(c.verdict).toBe('info');
		expect(c.summary).toContain('Rarely slept before');
	});

	test('nothing flags while the probe is not recording', () => {
		const db = setup();
		db.prepare("UPDATE config SET value = ? WHERE key = 'probe_last_contact'").run(String(NOW - 3600));
		member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		naps(db, '/dev/sdb', [30, 20, 10]);
		const r = buildSleepInspection(db, NOW);

		expect(r.recording).toBe(false);
		const peers = find(r.pools[0]!.disks[0]!.checks, 'peers');
		expect(peers.verdict).toBe('unknown');
	});

	test('a cron job on tank2 is not a task on tank', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank');
		db.prepare(
			`INSERT INTO scheduled_tasks (kind, task_id, name, command, schedule, timezone, fingerprint, first_seen_at, last_seen_at)
       VALUES ('cron', 1, 'sync', 'rsync -a /mnt/tank2/data /mnt/other', ?, 'UTC', 'f', ?, ?)`,
		).run(JSON.stringify({ minute: '0', hour: '1', dom: '*', month: '*', dow: '*' }), NOW, NOW);
		const c = find(buildSleepInspection(db, NOW).pools[0]!.checks, 'configured');

		expect(c.summary).toStartWith('0 scheduled tasks');
	});

	describe('configured row: attachments read or not (#401)', () => {
		const stamp = (db: Db, sync: object) =>
			db.prepare("INSERT INTO config (key, value) VALUES ('attachments_sync', ?)").run(JSON.stringify(sync));

		test('with no completed sweep it says so instead of counting zero', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			stamp(db, { ok_at: null, swept: [], failed_at: NOW - 60, error: 'probe /platform/attachments: status 503' });
			const c = find(buildSleepInspection(db, NOW).pools[0]!.checks, 'configured');

			expect(c.verdict).toBe('unknown');
			expect(c.summary).toContain('share/app attachments could not be read (the probe has not completed a sweep)');
			expect(c.summary).not.toContain('0 share/app');
			expect(c.facts.map(f => f.label)).toContain('Attachments · last read failed');
		});

		test('a sweep that read none of this pool is not a zero for it', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			stamp(db, { ok_at: NOW - 60, swept: ['tank2/data'], failed_at: null, error: null });
			const c = find(buildSleepInspection(db, NOW).pools[0]!.checks, 'configured');

			expect(c.verdict).toBe('unknown');
			expect(c.summary).toContain('no dataset on this pool was read');
		});

		// The probe keeps serving its last good sweep through an outage; core
		// stamps when that sweep ran, so its age is the outage.
		test('a sweep older than the probe would leave it is read as a failure', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			stamp(db, { ok_at: NOW - 3 * H, swept: ['tank'], failed_at: null, error: null });
			const c = find(buildSleepInspection(db, NOW).pools[0]!.checks, 'configured');

			expect(c.verdict).toBe('unknown');
			expect(c.summary).toContain("could not be read (the probe's last successful sweep was 3h ago)");
		});

		test('before any sweep it says not read yet, and why when the probe is waiting for drives', () => {
			const summary = (sync: object | null) => {
				const db = setup();
				member(db, '/dev/sda', 'tank');
				if (sync) stamp(db, sync);
				const c = find(buildSleepInspection(db, NOW).pools[0]!.checks, 'configured');
				expect(c).toMatchObject({ verdict: 'unknown', facts: [] });
				return c.summary;
			};

			expect(summary(null)).toContain('on this pool; share/app attachments not read yet; ');
			expect(summary({ ok_at: null, swept: [], failed_at: null, error: null, waiting: true })).toContain(
				'share/app attachments not read yet (SpinWatch waits until it sees every hard drive in the NAS awake, to avoid waking one); ',
			);
		});

		test('a pool added since the last sweep is not read yet, not failed, while the probe waits for drives', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			stamp(db, { ok_at: NOW - 76 * H, swept: ['pool2'], failed_at: null, error: null, waiting: true });
			const c = find(buildSleepInspection(db, NOW).pools[0]!.checks, 'configured');

			expect(c.verdict).toBe('unknown');
			expect(c.summary).toContain('share/app attachments not read yet (SpinWatch waits');
			expect(c.summary).not.toContain('could not be read');
		});

		test('an old sweep is an answer with its age while the probe waits for drives', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			stamp(db, { ok_at: NOW - 76 * H, swept: ['tank'], failed_at: null, error: null, waiting: true });
			const c = find(buildSleepInspection(db, NOW).pools[0]!.checks, 'configured');

			expect(c.verdict).toBe('none');
			expect(c.summary).toStartWith(
				'0 scheduled tasks and 0 share/app attachments on this pool (last read 3d ago; SpinWatch waits until it sees',
			);
			expect(c.summary).not.toContain('could not be read');
		});

		test('a sweep that read this pool makes zero a measurement', () => {
			const db = setup();
			member(db, '/dev/sda', 'tank');
			stamp(db, { ok_at: NOW - 60, swept: ['tank', 'tank/share1'], failed_at: null, error: null });
			const c = find(buildSleepInspection(db, NOW).pools[0]!.checks, 'configured');

			expect(c.verdict).toBe('none');
			expect(c.summary).toStartWith('0 scheduled tasks and 0 share/app attachments on this pool;');
			expect(c.facts).toContainEqual({ label: 'Attachments · datasets read', value: '2, 1m ago' });
		});
	});

	test('an unreadable pool-mate is unknown on the peer row, not asleep', () => {
		const db = setup();
		const sda = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: '/dev/sda', hdd_standby: '30' });
		db.prepare('UPDATE pool_memberships SET joined_at = ? WHERE disk_id = ?').run(NOW - 10 * D, sda);
		insertState(db, '/dev/sda', 'UNREADABLE', 'unreadable', NOW - 10 * D);
		member(db, '/dev/sdb', 'tank');
		naps(db, '/dev/sdb', [30, 20, 10]);
		const disk = buildSleepInspection(db, NOW).pools[0]!.disks.find(d => d.disk_id === sda)!;

		expect(find(disk.checks, 'peers').verdict).toBe('unknown');
		expect(find(disk.checks, 'sleep').verdict).toBe('unknown');
	});

	test('a drive never seen asleep is reported, not flagged, since no rule backs it', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank');
		const c = find(buildSleepInspection(db, NOW).pools[0]!.disks[0]!.checks, 'sleep');

		expect(c.verdict).toBe('info');
		expect(c.summary).toBe('Never observed in standby.');
	});

	test('flagged pool rows lead, placement first, each with its remedy (#533)', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank');
		db.prepare("INSERT INTO config (key, value) VALUES ('pool_placement', ?)").run(
			JSON.stringify([{ kind: 'docker_root', pool: 'tank', dataset: 'tank/docker', source: 'platform' }]),
		);
		db.prepare(
			"INSERT INTO io_sessions (process_name, pool, started_at, ended_at, open, capture_kind, active_seconds) VALUES ('foobar', 'tank', ?, ?, 0, 'ebpf_activity', 43200)",
		).run(NOW - 12 * H, NOW);
		const checks = buildSleepInspection(db, NOW).pools[0]!.checks;

		expect(checks.slice(0, 3).map(c => c.id)).toEqual(['placement', 'io_busy', 'pool_sleep_share']);
		expect(checks[0]!.remedy?.text).toBe("Consider moving Docker's data-root to an SSD pool.");
		expect(checks[1]!.cost).toBeCloseTo(1, 1);
		expect(checks[1]!.remedy?.text).toContain('SSD pool');
		expect(checks.filter(c => c.verdict !== 'flag').every(c => c.remedy === undefined)).toBe(true);
	});

	test('a flagged drive row leads its drive and says which setting to change (#533)', () => {
		const db = setup();
		const sda = member(db, '/dev/sda', 'tank', 'ALWAYS ON');
		member(db, '/dev/sdb', 'tank');
		const disks = buildSleepInspection(db, NOW).pools[0]!.disks;

		const flagged = disks.find(d => d.disk_id === sda)!.checks[0]!;
		expect(flagged.id).toBe('always_on');
		expect(flagged.remedy?.text).toContain('Storage → Disks → Edit → HDD Standby');
		expect(disks.find(d => d.disk_id !== sda)!.checks[0]!.id).toBe('sleep');
	});

	test('capture coverage for a pool starts when it was monitored, not with the collector', () => {
		const db = setup();
		member(db, '/dev/sda', 'pool2');
		registerDisk(db, { device: '/dev/sdb', pool: 'tank', serial: 'SERIAL123' }, NOW - 60);
		recordCaptureDrain(db, ['pool2'], NOW - 12 * H, NOW - 60, []);
		recordCaptureDrain(db, ['pool2', 'tank'], NOW - 60, NOW, []);
		const tank = buildSleepInspection(db, NOW).pools.find(p => p.pool === 'tank')!;
		expect(find(tank.checks, 'io_awake').facts).toEqual([
			{ label: 'Read-miss capture', value: '1 min of 12 h' },
			{ label: 'Writer capture', value: '1 min of 12 h' },
		]);
	});

	test('with writer tracing off, writer capture reads 0 s and the row says writers may be missing', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank');
		for (let t = NOW - 12 * H; t < NOW; t += 10) {
			const inactive = {
				from_ms: t * 1000 + 1,
				to_ms: (t + 10) * 1000,
				stream: 'txg_writers',
				reason: 'inactive' as const,
			};
			recordCaptureDrain(db, ['tank'], t, t + 10, [inactive]);
		}
		const awake = find(buildSleepInspection(db, NOW).pools[0]!.checks, 'io_awake');
		expect(awake.facts).toEqual([
			{ label: 'Read-miss capture', value: '12 h of 12 h' },
			{ label: 'Writer capture', value: expect.stringMatching(/^0 .* of 12 h$/) },
		]);
		expect(awake.summary).toContain('a writer keeping the pool awake may be missing');
	});

	test('pool_appdata placement alerts sit on the placement row, not the busy row', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank');
		db.prepare(
			"INSERT INTO alerts (key, rule, severity, title, pool) VALUES ('pool_appdata:placement:app_data:tank/apps', 'pool_appdata', 'info', 'tank hosts app configuration and state', 'tank')",
		).run();
		const checks = buildSleepInspection(db, NOW).pools[0]!.checks;

		expect(find(checks, 'io_busy').alerts).toEqual([]);
		expect(find(checks, 'placement').alerts).toHaveLength(1);
	});
});

describe('buildSleepInspection — unsupported drives (#356)', () => {
	function sas(db: Db, device: string, pool: string, hddStandby: string | null = 'ALWAYS ON'): number {
		const id = member(db, device, pool, hddStandby);
		insertState(db, device, 'UNSUPPORTED', 'unsupported', NOW - 10 * D + 60);
		return id;
	}

	test('a pool with an unsupported member is never reported asleep', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank');
		sas(db, '/dev/sdc', 'tank');
		naps(db, '/dev/sda', [30, 20, 10]);
		const share = find(buildSleepInspection(db, NOW).pools[0]!.checks, 'pool_sleep_share');

		expect(share.verdict).toBe('unknown');
		expect(share.summary).toContain('not ATA');
		expect(share.facts).toContainEqual({ label: 'Pool asleep, last 24h', value: 'unknown' });
	});

	test('the unsupported drive carries its tier and concludes nothing about sleep or HDD Standby', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank', 'ALWAYS ON');
		const sdc = sas(db, '/dev/sdc', 'tank');
		const disks = buildSleepInspection(db, NOW).pools[0]!.disks;
		const disk = disks.find(d => d.disk_id === sdc)!;

		expect(disk.tier).toBe('unsupported');
		expect(find(disk.checks, 'sleep').verdict).toBe('unknown');
		expect(find(disk.checks, 'restart').verdict).toBe('unknown');
		expect(find(disk.checks, 'peers').verdict).toBe('unknown');
		expect(find(disk.checks, 'always_on').verdict).toBe('none');

		const ata = find(disks.find(d => d.disk_id !== sdc)!.checks, 'always_on');
		expect(ata.verdict).toBe('flag');
		expect(ata.facts.find(f => f.label === 'Pool-mates')).toBeUndefined();
	});
});

describe('buildSleepInspection — power configuration (#20)', () => {
	const powerConfig = (db: Db) => find(buildSleepInspection(db, NOW).pools[0]!.disks[0]!.checks, 'power_config');
	const value = (c: ReturnType<typeof powerConfig>, label: string) => c.facts.find(f => f.label === label)?.value;

	test('states both sources in separate groups and never concludes', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank');
		registerDisk(db, {
			device: '/dev/sda',
			pool: 'tank',
			serial: '/dev/sda',
			adv_power_mgmt: '127',
			epc: JSON.stringify({ supported: true, standby_z: { enabled: true, ms: 1_800_000 } }),
		});
		const c = powerConfig(db);

		expect(c).toMatchObject({ verdict: 'info', alerts: [] });
		expect(c.facts.filter(f => f.group === 'Configured in TrueNAS').map(f => f.label)).toEqual(['HDD Standby', 'APM']);
		expect(value(c, 'HDD Standby')).toBe('30 min');
		expect(value(c, 'APM')).toBe('Level 127');
		expect(c.facts.filter(f => f.group === 'Reported by the drive')).toEqual([
			{ group: 'Reported by the drive', label: 'Standby Z', value: '30 min' },
		]);
	});

	// The #226 drive: legacy timer applied, every EPC Current zero and unstarred.
	test('a zero or disabled timer reads "not exposed", never "disabled"', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank');
		const off = { enabled: false, ms: 0 };
		registerDisk(db, {
			device: '/dev/sda',
			pool: 'tank',
			serial: '/dev/sda',
			epc: JSON.stringify({ supported: true, idle_a: off, idle_b: { enabled: false, ms: 600_000 }, standby_z: off }),
		});
		const reported = powerConfig(db).facts.filter(f => f.group === 'Reported by the drive');

		expect(reported.map(f => [f.label, f.value])).toEqual([
			['Idle A', 'not exposed'],
			['Idle B', 'not exposed'],
			['Standby Z', 'not exposed'],
		]);
		expect(JSON.stringify(powerConfig(db)).toLowerCase()).not.toContain('disabled');
	});

	test('an unsupported drive and an unread one say so', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank', null);
		expect(value(powerConfig(db), 'EPC timers')).toStartWith('not read yet');
		expect(value(powerConfig(db), 'HDD Standby')).toBe('not reported');

		registerDisk(db, {
			device: '/dev/sda',
			pool: 'tank',
			serial: '/dev/sda',
			epc: JSON.stringify({ supported: false }),
		});
		expect(value(powerConfig(db), 'EPC timers')).toBe('not exposed');
	});

	test('a drive the probe gave up reading says so, with its last timers while it has them', () => {
		const db = setup();
		member(db, '/dev/sda', 'tank');
		const gaveUp = 'EPC read gave up after repeated failures; restart the probe to retry';
		registerDisk(db, {
			device: '/dev/sda',
			pool: 'tank',
			serial: '/dev/sda',
			epc: JSON.stringify({ status: 'retired' }),
		});
		expect(value(powerConfig(db), 'EPC read')).toBe(gaveUp);
		expect(value(powerConfig(db), 'EPC timers')).toBeUndefined();

		registerDisk(db, {
			device: '/dev/sda',
			pool: 'tank',
			serial: '/dev/sda',
			epc: JSON.stringify({
				status: 'retired',
				read_at: 1_700_000_000,
				supported: true,
				standby_z: { enabled: true, ms: 1_800_000 },
			}),
		});
		expect(value(powerConfig(db), 'EPC read')).toBe(gaveUp);
		expect(value(powerConfig(db), 'Standby Z')).toBe('30 min');
	});

	test('a poll without EPC keeps the last reading', () => {
		const db = setup();
		const id = member(db, '/dev/sda', 'tank');
		const epc = JSON.stringify({ supported: false });
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: '/dev/sda', epc });
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: '/dev/sda' });
		expect(db.prepare('SELECT epc FROM disks WHERE id = ?').get(id)).toEqual({ epc });
	});
});
