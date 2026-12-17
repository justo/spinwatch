import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { insertState, insertWake, registerDisk, type WakeAttribution } from './index';
import { migrations, runMigrations } from './migrations';
import { getWakeEvent, listAttributions } from './queries/events';
import { getCauses } from './queries/stats';
import { queryWakeOnlyAttributions } from './queries/timeline';
import { UNNAMED_READ } from '../poller/attribution/transport';

function history(worker = 'z_rd_int') {
	const db = new Database(':memory:');
	runMigrations(
		db,
		migrations.filter(m => m.id < 39),
	);
	registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'FAKE-A' }, 1);
	registerDisk(db, { device: '/dev/sdb', pool: 'tank', serial: 'FAKE-B' }, 1);
	insertState(db, '/dev/sdb', 'STANDBY', 'sleep', 40, 40_100);
	insertState(db, '/dev/sdb', 'UNREADABLE', 'unreadable', 70);
	insertState(db, '/dev/sdb', 'ACTIVE', 'spinning', 100, 100_300);
	const attr: WakeAttribution = {
		process_name: worker,
		pool: 'tank',
		source: 'disk_read',
		read_count: 1,
		write_count: 0,
		first_event_at: 78,
		last_event_at: 78,
		confidence: 'medium',
		is_primary: true,
	};
	insertWake(db, {
		device: '/dev/sda',
		pool: 'tank',
		woken_at: 100,
		attributions: [attr],
		attributionStatus: 'confirmed',
	});
	for (const name of [worker, 'reader', 'second'])
		db.run(
			'INSERT INTO attribution_identities(identity_hash,raw_process,process,parent_process,first_seen,last_seen) VALUES (?,?,?,?,67,78)',
			[name, name, name, name === worker ? 'kthreadd' : ''],
		);
	db.run('UPDATE wake_attributions SET identity_id=1');
	db.run("INSERT INTO capture_spans(pool,stream,started_at,last_at) VALUES ('tank','reads',1,110)");
	db.run(
		"INSERT INTO io_sessions(pool,process_name,identity_id,started_at,ended_at,capture_kind,read_count,open) VALUES ('tank','reader',2,67,67,'ebpf_io',1,0)",
	);
	return db;
}

test('migration recovers the physical reader before a missed check across all primary queries', () => {
	const db = history();
	runMigrations(db);
	expect(getWakeEvent(db, 1)).toMatchObject({
		waker_process: 'reader',
		identity_id: 2,
		waker_first_event_at: 67,
		waker_ties: [],
	});
	expect(listAttributions(db, 1)).toMatchObject([
		{ is_primary: 1, source: 'disk_read' },
		{ is_primary: 0, identity_id: null, detail: expect.stringContaining('z_rd_int') },
	]);
	expect(getCauses(db, 0, 110).rows).toMatchObject([{ process: 'reader', wakes: 1 }]);
	expect(queryWakeOnlyAttributions(db, { from: 0, to: 110 })).toMatchObject([{ process_name: 'reader' }]);
	migrations.find(m => m.id === 39)!.up(db);
	expect(listAttributions(db, 1)).toHaveLength(2);
	db.close();
});

test.each([
	"UPDATE io_sessions SET capture_kind='ebpf_activity'",
	"UPDATE io_sessions SET pool='pool2'",
	'UPDATE io_sessions SET started_at=59, ended_at=59',
	'DELETE FROM capture_spans',
	"INSERT INTO capture_loss_spans(pool,stream,started_at,last_at) VALUES ('tank','reads',68,69)",
	"UPDATE disk_states SET checked_at=NULL WHERE tier='sleep'",
	'UPDATE wake_attributions SET first_event_at=98,last_event_at=98',
	"DELETE FROM disk_states WHERE raw_state='UNREADABLE'",
	"INSERT INTO io_sessions(pool,process_name,identity_id,started_at,ended_at,capture_kind,read_count,open) VALUES ('tank','second',3,66,66,'ebpf_io',1,0)",
])('leaves an unknown issuer for incomplete or ambiguous history (%s)', sql => {
	const db = history();
	db.run(sql);
	runMigrations(db);
	expect(getWakeEvent(db, 1)).toMatchObject({
		waker_process: UNNAMED_READ,
		attribution_source: 'zfs',
		identity_id: null,
		waker_ties: [],
	});
	db.close();
});

test('NFS remains a named waker and a tied app takes precedence over a worker', () => {
	for (const worker of ['nfsd', 'zvol_tq-0']) {
		const db = history(worker);
		db.run(
			"INSERT INTO wake_attributions(wake_event_id,process_name,pool,source,identity_id,read_count,write_count,first_event_at,last_event_at,relation) VALUES(1,'reader','tank','disk_read',2,1,0,78,78,'tie')",
		);
		runMigrations(db);
		expect(getWakeEvent(db, 1)).toMatchObject({ waker_process: worker === 'nfsd' ? 'nfsd' : 'reader' });
		expect(db.query('SELECT COUNT(*) AS n FROM wake_attributions WHERE is_primary=1').get()).toEqual({ n: 1 });
		db.close();
	}
});
