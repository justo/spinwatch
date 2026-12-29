import { describe, test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { runMigrations, migrations } from './migrations';
import { flushIoSessions, openMemoryDb } from './index';
import { getIdentityDetail, getIdentityEvents, listIdentities } from './queries/identities';

function hasColumn(db: Database, table: string, column: string): boolean {
	const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
	return cols.some(c => c.name === column);
}

function objects(db: Database, type: 'table' | 'index'): string[] {
	return (
		db.prepare(`SELECT name FROM sqlite_master WHERE type=? AND name NOT LIKE 'sqlite_%' ORDER BY name`).all(type) as {
			name: string;
		}[]
	).map(r => r.name);
}

test('migration 36 preserves watched capture spans and starts with no classified loss', () => {
	const db = new Database(':memory:');
	runMigrations(
		db,
		migrations.filter(m => m.id < 36),
	);
	db.run("INSERT INTO capture_spans (pool, stream, started_at, last_at) VALUES ('tank', 'reads', 100, 110)");
	runMigrations(db);
	expect(db.query('SELECT pool, stream, started_at, last_at, generation FROM capture_spans').all()).toEqual([
		{ pool: 'tank', stream: 'reads', started_at: 100, last_at: 110, generation: null },
	]);
	expect(db.query('SELECT COUNT(*) AS count FROM capture_loss_spans').get()).toEqual({ count: 0 });
	db.close();
});

describe('runMigrations', () => {
	test('records every migration on a fresh DB', () => {
		const db = openMemoryDb();
		const ids = (db.prepare('SELECT id FROM schema_migrations ORDER BY id').all() as { id: number }[]).map(r => r.id);
		expect(ids).toEqual(migrations.map(m => m.id));
	});

	test('is idempotent — a second run applies nothing and adds no duplicate rows', () => {
		const db = openMemoryDb();
		const before = db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number };
		expect(() => runMigrations(db)).not.toThrow();
		const after = db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number };
		expect(after.n).toBe(before.n);
	});

	test('applies only pending migrations when some are already recorded', () => {
		const db = openMemoryDb();
		db.exec('DROP TABLE schema_migrations');
		let calls = 0;
		const defs = [
			{
				id: 1,
				name: 'one',
				up: () => {
					calls++;
				},
			},
			{
				id: 2,
				name: 'two',
				up: () => {
					calls++;
				},
			},
		];
		runMigrations(db, defs); // both run → calls = 2
		runMigrations(db, [
			...defs,
			{
				id: 3,
				name: 'three',
				up: () => {
					calls++;
				},
			},
		]); // only #3 runs → calls = 3
		expect(calls).toBe(3);
	});
});

// An edit that drops a table or index from schema.sql fails nowhere until a
// query hits it at runtime. These pin the inventory.
describe('the consolidated baseline', () => {
	test('creates every table the app reads', () => {
		expect(objects(openMemoryDb(), 'table')).toEqual([
			'admin_account',
			'alerts',
			'api_keys',
			'app_version_state',
			'attribution_audit',
			'attribution_identities',
			'auth_state',
			'capture_loss_spans',
			'capture_pool_resumes',
			'capture_spans',
			'change_markers',
			'config',
			'daemon_sessions',
			'daemon_status',
			'dataset_attachments',
			'disabled_pools',
			'disk_states',
			'disks',
			'enhanced_tracing',
			'hdddb_state',
			'io_activity_seconds',
			'io_rollup_hourly',
			'io_session_datasets',
			'io_sessions',
			'kb_backfill_runs',
			'kb_program_content',
			'kb_state',
			'log_levels',
			'maintenance_spans',
			'middleware_jobs',
			'notification_target',
			'platform_credential',
			'platter_busy_hourly',
			'platter_io',
			'pool_memberships',
			'power_poll_spans',
			'remedy_managed',
			'remedy_status',
			'remedy_write_credential',
			'scheduled_tasks',
			'schema_migrations',
			'sessions',
			'tier_rederive_changes',
			'tier_rederive_runs',
			'ui_preferences',
			'vdev_state_history',
			'wake_attributions',
			'wake_event_disks',
			'wake_events',
			'wake_smb_samples',
			'wake_smb_sessions',
		]);
	});

	test('creates every index', () => {
		// idx_wake_attributions_identity_id: intended by #78, lost to a name
		// collision with #15's, restored by the squash.
		expect(objects(openMemoryDb(), 'index')).toEqual([
			'idx_alerts_active',
			'idx_api_keys_hash',
			'idx_attribution_audit_identity',
			'idx_attribution_audit_run',
			'idx_capture_spans_pool_last',
			'idx_change_markers_at',
			'idx_change_markers_ref',
			'idx_daemon_sessions_time',
			'idx_dataset_attachments_dataset',
			'idx_dataset_attachments_open',
			'idx_disk_states_lookup',
			'idx_disk_states_sleep',
			'idx_identities_cause',
			'idx_identities_kb',
			'idx_io_rollup_identity',
			'idx_io_sessions_ended',
			'idx_io_sessions_logical_identity',
			'idx_io_sessions_logical_pool',
			'idx_io_sessions_open',
			'idx_io_sessions_physical_pool_end',
			'idx_kb_program_content_updated',
			'idx_maintenance_open',
			'idx_maintenance_window',
			'idx_memberships_by_device',
			'idx_memberships_by_pool',
			'idx_middleware_jobs_identity',
			'idx_middleware_jobs_started',
			'idx_one_active_membership',
			'idx_one_active_membership_per_device',
			'idx_power_poll_spans_last',
			'idx_scheduled_tasks_open',
			'idx_sessions_legacy_activity',
			'idx_tier_rederive_changes_run',
			'idx_vdev_history_lookup',
			'idx_wake_attributions_event',
			'idx_wake_attributions_identity',
			'idx_wake_attributions_identity_id',
			'idx_wake_attributions_primary_window',
			'idx_wake_event_disks_disk',
			'idx_wake_events_pool_woken_id',
			'idx_wake_events_woken',
			'idx_wake_events_woken_id',
		]);
	});

	test('seeds exactly the user-editable settings', () => {
		const db = openMemoryDb();
		const rows = db.prepare('SELECT key, value FROM config ORDER BY key').all() as { key: string; value: string }[];
		expect(rows).toEqual([
			{ key: 'attribution_window_seconds', value: '90' },
			{ key: 'continuous_attribution_enabled', value: 'true' },
			{ key: 'continuous_retention_days', value: '7' },
			{ key: 'continuous_sample_interval_seconds', value: '10' },
			{ key: 'ping_interval_seconds', value: '5' },
			{ key: 'platter_io_retention_days', value: '30' },
			{ key: 'poll_interval_seconds', value: '30' },
			{ key: 'retention_days', value: '0' },
			{ key: 'session_gap_seconds', value: '120' },
		]);
	});

	test('the seed never overwrites a value already set', () => {
		// Matters on any DB reaching the baseline with config already populated.
		const db = new Database(':memory:');
		db.exec('PRAGMA foreign_keys = ON');
		db.exec(
			'CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT (unixepoch()))',
		);
		db.exec("INSERT INTO config (key, value) VALUES ('attribution_window_seconds', '42')");

		runMigrations(db);

		const win = db.prepare("SELECT value FROM config WHERE key = 'attribution_window_seconds'").get() as {
			value: string;
		};
		expect(win.value).toBe('42');
	});

	test('wake_events is per-pool, with members and platter I/O on the join table', () => {
		const db = openMemoryDb();
		expect(hasColumn(db, 'wake_events', 'pool')).toBe(true);
		expect(hasColumn(db, 'wake_events', 'disk_id')).toBe(false);
		expect(hasColumn(db, 'wake_event_disks', 'disk_id')).toBe(true);
		for (const col of [
			'io_sampled',
			'io_reset',
			'io_reads',
			'io_writes',
			'io_sectors_read',
			'io_sectors_written',
			'io_ticks',
			'io_window_from',
			'io_window_to',
		]) {
			expect(hasColumn(db, 'wake_event_disks', col)).toBe(true);
		}
	});

	// Removed by #23: SpinWatch monitors sleep/wake, not drive health.
	test('SMART recording left no trace', () => {
		const db = openMemoryDb();
		expect(hasColumn(db, 'wake_events', 'power_on_hours')).toBe(false);
		expect(hasColumn(db, 'wake_event_disks', 'power_on_hours')).toBe(false);
		expect(db.prepare("SELECT value FROM config WHERE key = 'smart_attrs_on_wake'").get()).toBeNull();
	});

	test("disk_states.tier accepts 'unreadable'", () => {
		const db = openMemoryDb();
		db.prepare('INSERT INTO disks (id, serial) VALUES (1, ?)').run('SERIAL123');
		expect(() =>
			db
				.prepare('INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (1, ?, ?, 1)')
				.run('UNKNOWN', 'unreadable'),
		).not.toThrow();
		expect(() =>
			db
				.prepare('INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (1, ?, ?, 2)')
				.run('ACTIVE', 'bogus'),
		).toThrow();
	});
});

describe('migration 7: unsupported tier (#356)', () => {
	const insert = (db: Database, tier: string, at: number) =>
		db
			.prepare('INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (1, ?, ?, ?)')
			.run('UNSUPPORTED', tier, at);

	test("disk_states.tier accepts 'unsupported'", () => {
		const db = openMemoryDb();
		db.prepare('INSERT INTO disks (id, serial) VALUES (1, ?)').run('SERIAL123');
		expect(() => insert(db, 'unsupported', 1)).not.toThrow();
		expect(() => insert(db, 'bogus', 2)).toThrow();
	});

	test('rebuilds a pre-#356 table keeping its rows and index', () => {
		const db = new Database(':memory:');
		db.exec('PRAGMA foreign_keys = ON');
		runMigrations(
			db,
			migrations.filter(m => m.id < 7),
		);
		db.prepare('INSERT INTO disks (id, serial) VALUES (1, ?)').run('SERIAL123');
		db.prepare(
			"INSERT INTO disk_states (id, disk_id, raw_state, tier, recorded_at) VALUES (9, 1, 'STANDBY', 'sleep', 5)",
		).run();
		expect(() => insert(db, 'unsupported', 6)).toThrow();

		runMigrations(db);

		expect(db.prepare('SELECT id, raw_state, tier, recorded_at FROM disk_states').all()).toEqual([
			{ id: 9, raw_state: 'STANDBY', tier: 'sleep', recorded_at: 5 },
		]);
		expect(() => insert(db, 'unsupported', 6)).not.toThrow();
		expect(objects(db, 'index')).toContain('idx_disk_states_lookup');
		db.prepare('DELETE FROM disks WHERE id = 1').run();
		expect(db.prepare('SELECT COUNT(*) AS n FROM disk_states').get()).toEqual({ n: 0 });
	});

	test('retires positional matched_signature values and stores ids as TEXT (#219)', () => {
		const db = new Database(':memory:');
		runMigrations(
			db,
			migrations.filter(m => m.id < 9),
		);
		db.prepare(
			`INSERT INTO attribution_audit (id, identity_id, at, kb_fingerprint, old_cause, new_cause, matched_signature)
       VALUES (4, 1, 5, 'fp', NULL, 'truenas-middlewared', 3)`,
		).run();

		runMigrations(
			db,
			migrations.filter(m => m.id <= 9),
		);

		const column = (db.prepare('PRAGMA table_info(attribution_audit)').all() as { name: string; type: string }[]).find(
			c => c.name === 'matched_signature',
		);
		expect(column?.type).toBe('TEXT');
		expect(db.prepare('SELECT id, new_cause, matched_signature FROM attribution_audit').all()).toEqual([
			{ id: 4, new_cause: 'truenas-middlewared', matched_signature: null },
		]);
		expect(objects(db, 'index')).toContain('idx_attribution_audit_identity');
	});
});

describe('migration 12: recompute tiers (#396)', () => {
	const retier = migrations.find(m => m.id === 12)!;

	test('rows stored under the old sleep default take the tier resolveTier gives now', () => {
		const db = openMemoryDb();
		db.prepare('INSERT INTO disks (id, serial, model) VALUES (1, ?, ?)').run('SERIAL123', 'ST16000NM001G-2KK103');
		const insert = db.prepare('INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (1, ?, ?, ?)');
		insert.run('IDLE', 'sleep', 1);
		insert.run('UNKNOWN', 'sleep', 2);
		insert.run('STANDBY_Z', 'sleep', 3);
		insert.run('UNMONITORED', 'unreadable', 4);
		retier.up(db);
		const tiers = db.prepare('SELECT raw_state, tier FROM disk_states ORDER BY recorded_at').all();
		expect(tiers).toEqual([
			{ raw_state: 'IDLE', tier: 'spinning' },
			{ raw_state: 'UNKNOWN', tier: 'unreadable' },
			{ raw_state: 'STANDBY_Z', tier: 'sleep' },
			{ raw_state: 'UNMONITORED', tier: 'unreadable' },
		]);
	});
});

test('a pre-eBPF database upgrades through provenance and the purge, keeping its power history', () => {
	const db = new Database(':memory:');
	// Stop before later migrations can create indexes on the provenance columns
	// that the current base schema already includes.
	runMigrations(
		db,
		migrations.filter(m => m.id < 30),
	);
	db.exec(`
		ALTER TABLE wake_events DROP COLUMN attribution_status;
		ALTER TABLE io_sessions DROP COLUMN capture_kind;
		INSERT INTO disks (id, serial) VALUES (1, 'FIXTURE-1');
		INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (1, 'ACTIVE', 'spinning', 100);
		INSERT INTO wake_events (woken_at, pool) VALUES (100, 'tank');
		INSERT INTO io_sessions (process_name, pool, started_at, ended_at) VALUES ('fixture-reader', 'tank', 100, 110);
	`);
	runMigrations(db);
	expect(db.query('SELECT checked_at, recorded_at FROM disk_states').get()).toEqual({
		checked_at: null,
		recorded_at: 100,
	});
	expect(db.query('SELECT attribution_status, woken_at FROM wake_events').get()).toEqual({
		attribution_status: 'unavailable',
		woken_at: 100,
	});
	expect(db.query('SELECT COUNT(*) AS n FROM io_sessions').get()).toEqual({ n: 0 });
	expect(objects(db, 'index')).toContain('idx_sessions_legacy_activity');
	db.close();
});

describe('migration 32: capture coverage', () => {
	test('still applies on a database that recorded #654’s migration 31', () => {
		const db = new Database(':memory:');
		const toggle = { id: 31, name: 'runtime eBPF tracing toggle (#654)', up: () => {} };
		runMigrations(db, [...migrations.filter(m => m.id < 31), toggle]);
		runMigrations(db, [...migrations, toggle]);
		expect(objects(db, 'table')).toContain('capture_spans');
		expect(hasColumn(db, 'capture_spans', 'stream')).toBe(true);
		expect(hasColumn(db, 'io_rollup_hourly', 'legacy_seconds')).toBe(false);
	});
});

describe('migration 33: eBPF-only capture', () => {
	test('clears the retired watch-path alert and its config', () => {
		const db = new Database(':memory:');
		runMigrations(
			db,
			migrations.filter(m => m.id < 33),
		);
		db.prepare(
			"INSERT INTO alerts (key, rule, severity, title) VALUES ('attribution_no_paths', 'attribution_no_paths', 'warn', 'x')",
		).run();
		db.prepare(
			"INSERT INTO alerts (key, rule, severity, title) VALUES ('probe_unreachable', 'probe_unreachable', 'warn', 'y')",
		).run();
		db.prepare("INSERT INTO config (key, value) VALUES ('daemon_fatrace_paths', '[]')").run();
		runMigrations(db);
		const active = db.prepare('SELECT rule FROM alerts WHERE cleared_at IS NULL').all() as { rule: string }[];
		expect(active.map(a => a.rule)).toEqual(['probe_unreachable']);
		const keys = (db.prepare('SELECT key FROM config').all() as { key: string }[]).map(r => r.key);
		expect(keys).not.toContain('daemon_fatrace_paths');
		expect(keys).not.toContain('attribution_high_threshold_seconds');
	});
});

describe('migration 34: eBPF-only settings', () => {
	test('drops the fatrace toggle and the pool-access snapshot, keeping the attribution window', () => {
		const db = new Database(':memory:');
		runMigrations(
			db,
			migrations.filter(m => m.id < 34),
		);
		db.prepare("INSERT INTO config (key, value) VALUES ('pool_access', '[]')").run();
		db.prepare("UPDATE config SET value = 'false' WHERE key = 'fatrace_enabled'").run();
		runMigrations(db);
		const keys = (db.prepare('SELECT key FROM config').all() as { key: string }[]).map(r => r.key);
		expect(keys).not.toContain('fatrace_enabled');
		expect(keys).not.toContain('pool_access');
		expect(keys).toContain('attribution_window_seconds');
	});
});

describe('migration 35: purge fanotify-era history', () => {
	function beforePurge(): Database {
		const db = new Database(':memory:');
		db.exec('PRAGMA foreign_keys = ON');
		runMigrations(
			db,
			migrations.filter(m => m.id < 35),
		);
		const identity = db.prepare(
			'INSERT INTO attribution_identities (id, identity_hash, raw_process, sample_path, first_seen, last_seen) VALUES (?, ?, ?, ?, 0, 0)',
		);
		for (const [id, name] of [
			[1, 'legacy'],
			[2, 'reader'],
			[3, 'rolled-up'],
			[4, 'orphan'],
			[5, 'both'],
		] as const) {
			identity.run(id, `hash-${name}`, name, '/mnt/tank/x');
		}
		db.exec(`
			INSERT INTO disks (id, serial) VALUES (1, 'FIXTURE-1');
			INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (1, 'ACTIVE', 'spinning', 100);
			INSERT INTO wake_events (id, woken_at, pool, attribution_status) VALUES
			  (1, 100, 'tank', NULL), (2, 200, 'tank', 'confirmed'), (3, 300, 'tank', 'unavailable');
			INSERT INTO wake_event_disks (wake_event_id, disk_id) VALUES (1, 1), (2, 1), (3, 1);
			INSERT INTO wake_attributions
			  (wake_event_id, process_name, pool, write_count, first_event_at, last_event_at, source, is_primary, identity_id) VALUES
			  (1, 'legacy', 'tank', 1, 99, 99, 'file', 1, 1),
			  (1, 'ZFS scrub', 'tank', 0, 99, 99, 'zfs', 0, NULL),
			  (2, 'reader', 'tank', 0, 199, 199, 'disk_read', 1, 2),
			  (3, 'ZFS scrub', 'tank', 0, 299, 299, 'zfs', 0, NULL);
			INSERT INTO attribution_audit (identity_id, at, kb_fingerprint) VALUES (1, 100, 'fp');
			INSERT INTO io_sessions
			  (process_name, pool, started_at, ended_at, read_count, write_count, active_seconds, identity_id, capture_kind) VALUES
			  ('legacy', 'tank', 90, 99, 3, 0, 9, 1, 'fanotify'),
			  ('both', 'tank', 90, 99, 5, 1, 9, 5, 'fanotify'),
			  ('both', 'tank', 190, 199, 4, 2, 9, 5, 'ebpf_activity'),
			  ('reader', 'tank', 190, 199, 7, 0, 9, 2, 'ebpf_io');
			INSERT INTO io_rollup_hourly
			  (pool, hour_start, proc_key, identity_id, process_name, active_seconds, read_count, write_count, sessions, last_at,
			   legacy_seconds) VALUES
			  ('tank', 0, 'i:1', 1, 'legacy', 9, 3, 0, 1, 99, 9),
			  ('tank', 0, 'i:5', 5, 'both', 18, 9, 3, 2, 199, 9),
			  ('tank', 3600, 'i:3', 3, 'rolled-up', 60, 6, 6, 1, 3660, 0);
			INSERT INTO change_markers (at, kind, source, scope, label) VALUES
			  (150, 'capture_changed', 'detected', 'system', 'Activity capture changed to eBPF'),
			  (160, 'operator', 'operator', 'system', 'kept');
			INSERT INTO config (key, value) VALUES ('capture_backend', 'ebpf');
		`);
		return db;
	}

	test('drops file-event causes, sessions, estimates and the capture marker', () => {
		const db = beforePurge();
		runMigrations(db);
		expect(db.query('SELECT wake_event_id, source FROM wake_attributions ORDER BY id').all()).toEqual([
			{ wake_event_id: 2, source: 'disk_read' },
			{ wake_event_id: 3, source: 'zfs' },
		]);
		expect(db.query('SELECT attribution_status AS s FROM wake_events ORDER BY id').all()).toEqual([
			{ s: 'unavailable' },
			{ s: 'confirmed' },
			{ s: 'unavailable' },
		]);
		expect(db.query('SELECT COUNT(*) AS n FROM wake_event_disks').get()).toEqual({ n: 3 });
		expect(db.query('SELECT capture_kind AS k FROM io_sessions ORDER BY id').all()).toEqual([
			{ k: 'ebpf_activity' },
			{ k: 'ebpf_io' },
		]);
		expect(hasColumn(db, 'io_rollup_hourly', 'legacy_seconds')).toBe(false);
		expect(db.query('SELECT kind FROM change_markers').all()).toEqual([{ kind: 'operator' }]);
		expect(db.query("SELECT 1 FROM config WHERE key = 'capture_backend'").get()).toBeNull();
	});

	const rollupRows = (db: Database) =>
		db
			.query(
				`SELECT pool, hour_start, proc_key, identity_id, process_name, active_seconds, read_count, write_count, sessions,
                last_at
           FROM io_rollup_hourly ORDER BY pool, hour_start, proc_key`,
			)
			.all();

	test('drops every hour holding pre-eBPF time, mixed ones included, and leaves a clean hour exactly as it was', () => {
		const db = beforePurge();
		runMigrations(db);
		// i:1 held only file events and i:5 both; only i:3 had legacy_seconds = 0.
		expect(rollupRows(db)).toEqual([
			{
				pool: 'tank',
				hour_start: 3600,
				proc_key: 'i:3',
				identity_id: 3,
				process_name: 'rolled-up',
				active_seconds: 60,
				read_count: 6,
				write_count: 6,
				sessions: 1,
				last_at: 3660,
			},
		]);
		expect(hasColumn(db, 'io_rollup_hourly', 'legacy_seconds')).toBe(false);
	});

	test('drops an hour written before migration 32, which marked it as pre-eBPF time', () => {
		const db = new Database(':memory:');
		runMigrations(
			db,
			migrations.filter(m => m.id < 32),
		);
		db.exec(`
			INSERT INTO io_rollup_hourly
			  (pool, hour_start, proc_key, identity_id, process_name, active_seconds, read_count, write_count, sessions, last_at)
			VALUES ('tank', 0, 'n:early', NULL, 'early', 300, 30, 10, 1, 3600);
		`);
		runMigrations(
			db,
			migrations.filter(m => m.id < 35),
		);
		expect(db.query('SELECT legacy_seconds FROM io_rollup_hourly').all()).toEqual([{ legacy_seconds: 300 }]);
		runMigrations(db);
		expect(rollupRows(db)).toEqual([]);
		expect(hasColumn(db, 'io_rollup_hourly', 'legacy_seconds')).toBe(false);
	});

	test('keeps an identity any session, attribution or hourly row still names, and drops the rest', () => {
		const db = beforePurge();
		runMigrations(db);
		expect(db.query('SELECT id FROM attribution_identities ORDER BY id').all()).toEqual([
			{ id: 2 },
			{ id: 3 },
			{ id: 5 },
		]);
		expect(db.query('SELECT COUNT(*) AS n FROM attribution_audit').get()).toEqual({ n: 0 });
		expect(hasColumn(db, 'attribution_identities', 'sample_path')).toBe(false);
	});

	test('the purged database takes new eBPF writes and serves its read models', () => {
		const db = beforePurge();
		runMigrations(db);
		flushIoSessions(db, [
			{
				id: null,
				process_name: 'rsync',
				container_id: '',
				container_name: '',
				pool: 'tank',
				dataset: 'tank/media',
				started_at: 3600,
				ended_at: 3700,
				read_count: 1,
				write_count: 0,
				sample_count: 1,
				active_seconds: 100,
				open: false,
				capture_kind: 'ebpf_activity',
				identity: {
					rawProcess: 'rsync',
					commandLine: 'rsync -a',
					parentProcess: '',
					containerId: '',
					containerName: '',
					runtime: '',
					userId: null,
					cgroupPath: '',
					process: 'rsync',
					containerImage: '',
					composeProject: '',
					composeService: '',
					knownCause: null,
					kbFingerprint: '',
				},
			},
		]);
		const rsync = listIdentities(db).find(r => r.raw_process === 'rsync')!;
		expect(getIdentityDetail(db, rsync.id)!.datasets).toEqual(['tank/media']);
		expect(getIdentityEvents(db, 5, 10)).toHaveLength(1);
		expect(db.query("SELECT active_seconds FROM io_rollup_hourly WHERE process_name = 'rsync'").get()).toEqual({
			active_seconds: 100,
		});
		db.close();
	});

	test('a fresh install ends with neither legacy column', () => {
		const db = openMemoryDb();
		expect(hasColumn(db, 'attribution_identities', 'sample_path')).toBe(false);
		expect(hasColumn(db, 'io_rollup_hourly', 'legacy_seconds')).toBe(false);
	});
});

describe('migration 40: index logical sessions apart from physical runs', () => {
	const sessionIndexes = (db: Database) => objects(db, 'index').filter(n => n.startsWith('idx_io_sessions_'));
	const expected = [
		'idx_io_sessions_ended',
		'idx_io_sessions_logical_identity',
		'idx_io_sessions_logical_pool',
		'idx_io_sessions_open',
		'idx_io_sessions_physical_pool_end',
	];

	test('a fresh install has the logical indexes and no full identity index', () => {
		expect(sessionIndexes(openMemoryDb())).toEqual(expected);
	});

	test('an existing database keeps every row and indexes physical runs separately', () => {
		const db = new Database(':memory:');
		runMigrations(
			db,
			migrations.filter(m => m.id < 40),
		);
		expect(sessionIndexes(db)).toContain('idx_io_sessions_identity');
		expect(sessionIndexes(db)).toContain('idx_io_sessions_pool_started');
		db.exec(`
			INSERT INTO attribution_identities (id, identity_hash, raw_process, first_seen, last_seen)
				VALUES (1, 'a', 'reader-app', 1, 1);
			INSERT INTO io_sessions (id, identity_id, process_name, pool, started_at, ended_at, read_count, capture_kind) VALUES
				(1, 1, 'reader-app', 'tank', 100, 110, 4, 'ebpf_activity'),
				(2, 1, 'reader-app', 'tank', 101, 102, 2, 'ebpf_io'),
				(3, NULL, 'reader-app', 'pool2', 103, 104, 1, 'ebpf_activity');
		`);
		const rows = db.query('SELECT * FROM io_sessions ORDER BY id').all();

		runMigrations(db);

		expect(sessionIndexes(db)).toEqual(expected);
		expect(db.query('SELECT * FROM io_sessions ORDER BY id').all()).toEqual(rows);
		const indexed = (name: string) =>
			db.query(`SELECT id FROM io_sessions INDEXED BY ${name} WHERE capture_kind <> 'ebpf_io' ORDER BY id`).all();
		for (const name of ['idx_io_sessions_logical_identity', 'idx_io_sessions_logical_pool']) {
			expect(indexed(name)).toEqual([{ id: 1 }, { id: 3 }]);
		}
		expect(
			db
				.query("SELECT id FROM io_sessions INDEXED BY idx_io_sessions_physical_pool_end WHERE capture_kind = 'ebpf_io'")
				.all(),
		).toEqual([{ id: 2 }]);
		expect(db.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
	});
});

describe('migration 41: app version tracking', () => {
	const VERSION = { id: 1, version: '0.0.4+abc1234' };
	const addVersion = (db: Database) =>
		db.prepare('INSERT INTO app_version_state (id, version) VALUES (?, ?)').run(VERSION.id, VERSION.version);
	const recorded = (db: Database) => db.query('SELECT id, name FROM schema_migrations ORDER BY id').all();
	const all = migrations.map(({ id, name }) => ({ id, name })).sort((a, b) => a.id - b.id);

	// develop shipped version tracking as 30 before the eBPF branch, with its own 30, merged.
	function developDb(): Database {
		const db = new Database(':memory:');
		runMigrations(
			db,
			migrations.filter(m => m.id < 30),
		);
		db.exec(`
			ALTER TABLE wake_events DROP COLUMN attribution_status;
			ALTER TABLE io_sessions DROP COLUMN capture_kind;
		`);
		const tracking = migrations.find(m => m.name === 'app version tracking')!;
		tracking.up(db);
		db.prepare('INSERT INTO schema_migrations (id, name) VALUES (30, ?)').run(tracking.name);
		addVersion(db);
		return db;
	}

	test('a develop database that recorded it as 30 gets every eBPF migration and keeps its version', () => {
		const db = developDb();
		runMigrations(db);
		expect(recorded(db)).toEqual(all);
		expect(hasColumn(db, 'wake_events', 'attribution_status')).toBe(true);
		expect(hasColumn(db, 'io_sessions', 'capture_kind')).toBe(true);
		expect(objects(db, 'index')).toEqual(objects(openMemoryDb(), 'index'));
		expect(objects(db, 'table')).toEqual(objects(openMemoryDb(), 'table'));
		expect(db.query('SELECT * FROM app_version_state').all()).toEqual([VERSION]);
	});

	test('an eBPF database at 40 keeps its own 30 and gains only this table', () => {
		const db = new Database(':memory:');
		runMigrations(
			db,
			migrations.filter(m => m.id < 41),
		);
		const before = recorded(db);
		runMigrations(db);
		expect(recorded(db)).toEqual(all);
		expect(recorded(db).filter(m => (m as { id: number }).id < 41)).toEqual(before);
		addVersion(db);
		runMigrations(db);
		expect(db.query('SELECT * FROM app_version_state').all()).toEqual([VERSION]);
	});

	test('a failed upgrade leaves the develop numbering alone', () => {
		const db = developDb();
		const before = recorded(db);
		const broken = {
			id: 99,
			name: 'broken',
			up: () => {
				throw new Error('broken');
			},
		};
		expect(() => runMigrations(db, [...migrations, broken])).toThrow('broken');
		expect(recorded(db)).toEqual(before);
		expect(hasColumn(db, 'wake_events', 'attribution_status')).toBe(false);
	});
});
