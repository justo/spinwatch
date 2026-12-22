import { expect, test } from 'bun:test';
import { insertState, openMemoryDb, registerDisk } from '..';
import { recordCaptureDrain } from './captureSpans';
import { sessionPower } from './sessionPower';

function fixture(tier: 'sleep' | 'spinning' = 'sleep') {
	const db = openMemoryDb();
	for (const device of ['/dev/sda', '/dev/sdb']) {
		registerDisk(db, { device, serial: device, pool: 'tank' }, 5);
		insertState(db, device, tier === 'sleep' ? 'STANDBY' : 'ACTIVE', tier, 20, 20000);
	}
	db.run('UPDATE disks SET last_seen_at=180');
	db.run('INSERT INTO power_poll_spans(started_at,last_at) VALUES (10,180)');
	db.run(`INSERT INTO attribution_identities (identity_hash, process, raw_process, command_line, first_seen, last_seen)
		VALUES ('h1','restic','restic','restic backup',20,90)`);
	db.run(`INSERT INTO io_sessions(process_name,pool,started_at,ended_at,read_count,write_count,open,identity_id,capture_kind)
		VALUES ('restic','tank',59,62,12,0,0,1,'ebpf_activity')`);
	for (const at of [0, 60]) {
		db.run(
			`INSERT INTO platter_io(bucket_start,disk_id,reset,reads,writes,sectors_read,sectors_written,io_ticks,sampled_from,sampled_to)
			SELECT ?1,id,0,0,0,0,0,0,?1,?1+60 FROM disks`,
			[at],
		);
	}
	recordCaptureDrain(db, ['tank'], 20, 120, []);
	return db;
}

test('every member was awake before the run, including a reduced RPM drive', () => {
	const db = fixture('spinning');
	insertState(db, '/dev/sdb', 'IDLE_B', 'low_power', 60, 60000);
	db.run('UPDATE io_sessions SET write_count=3');
	db.run('DELETE FROM platter_io');
	expect(sessionPower(db, 1, 1)).toBe('already_awake');
	expect(sessionPower(db, 2, 1)).toBeNull();
	expect(sessionPower(db, 1, 2)).toBeNull();
});

test('sleeping pool with complete, idle samples on both sides of the minute boundary', () => {
	const db = fixture();
	expect(sessionPower(db, 1, 1)).toBe('no_disk_reads');
	db.run('UPDATE io_sessions SET ended_at=59');
	expect(sessionPower(db, 1, 1)).toBe('no_disk_reads');
});

for (const sql of [
	'UPDATE io_sessions SET open=1',
	"UPDATE io_sessions SET capture_kind='ebpf_io'",
	'UPDATE disk_states SET checked_at=NULL WHERE disk_id=1',
	"UPDATE disk_states SET tier='unreadable' WHERE disk_id=1",
	"UPDATE disk_states SET tier='sleep' WHERE disk_id=1",
	'UPDATE disk_states SET recorded_at=59, checked_at=59000',
	'UPDATE pool_memberships SET left_at=61 WHERE disk_id=2',
	'UPDATE pool_memberships SET joined_at=60 WHERE disk_id=2',
	'UPDATE disks SET last_seen_at=60 WHERE id=2',
	'UPDATE power_poll_spans SET last_at=62',
	'DELETE FROM disk_states WHERE disk_id=2',
	'DELETE FROM pool_memberships',
]) {
	test(`withhold an awake explanation for ${sql}`, () => {
		const db = fixture('spinning');
		db.run(sql);
		expect(sessionPower(db, 1, 1)).toBeNull();
	});
}

test('a brief change within the run disqualifies an otherwise steady pool', () => {
	const db = fixture('spinning');
	insertState(db, '/dev/sdb', 'STANDBY', 'sleep', 60, 60000);
	insertState(db, '/dev/sdb', 'ACTIVE', 'spinning', 61, 61000);
	expect(sessionPower(db, 1, 1)).toBeNull();
});

for (const sql of [
	'UPDATE io_sessions SET write_count=1',
	'UPDATE io_sessions SET read_count=0',
	"DELETE FROM capture_spans WHERE stream='activity'",
	"UPDATE capture_spans SET last_at=62 WHERE stream='reads'",
	"INSERT INTO capture_loss_spans(pool,stream,started_at,last_at) VALUES('tank','reads',59,60)",
	"INSERT INTO io_sessions(process_name,pool,started_at,ended_at,read_count,capture_kind) VALUES('z_rd_int','tank',62,62,1,'ebpf_io')",
	'UPDATE platter_io SET reads=1 WHERE disk_id=2 AND bucket_start=0',
	'UPDATE platter_io SET io_ticks=1 WHERE disk_id=1 AND bucket_start=60',
	'UPDATE platter_io SET reset=1 WHERE disk_id=2',
	'UPDATE platter_io SET sampled_from=61 WHERE bucket_start=60',
	'DELETE FROM platter_io WHERE disk_id=2 AND bucket_start=60',
]) {
	test(`withhold the no-disk-read explanation for ${sql}`, () => {
		const db = fixture();
		db.run(sql);
		expect(sessionPower(db, 1, 1)).toBeNull();
	});
}
