import { describe, test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { runMigrations, migrations } from './migrations';
import { openMemoryDb } from './index';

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

describe('runMigrations', () => {
	test('records every migration on a fresh DB', () => {
		const db = openMemoryDb();
		const ids = (db.prepare('SELECT id FROM schema_migrations ORDER BY id').all() as { id: number }[]).map(r => r.id);
		expect(ids).toEqual(migrations.map(m => m.id));
	});

	// A reused id — the hazard a merge renumber exists to avoid — would silently
	// shadow one migration with another, since schema_migrations keys on id.
	test('every migration id is unique', () => {
		const ids = migrations.map(m => m.id);
		expect(new Set(ids).size).toBe(ids.length);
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
			'attribution_audit',
			'attribution_identities',
			'auth_state',
			'change_markers',
			'config',
			'daemon_sessions',
			'daemon_status',
			'dataset_attachments',
			'disabled_pools',
			'disk_states',
			'disks',
			'hdddb_state',
			'io_rollup_hourly',
			'io_sessions',
			'kb_backfill_runs',
			'kb_program_content',
			'kb_state',
			'log_levels',
			'maintenance_spans',
			'middleware_jobs',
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
			'idx_change_markers_at',
			'idx_change_markers_ref',
			'idx_daemon_sessions_time',
			'idx_dataset_attachments_dataset',
			'idx_dataset_attachments_open',
			'idx_disk_states_lookup',
			'idx_identities_cause',
			'idx_identities_kb',
			'idx_io_sessions_ended',
			'idx_io_sessions_identity',
			'idx_io_sessions_open',
			'idx_io_sessions_pool_started',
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
			'idx_tier_rederive_changes_run',
			'idx_vdev_history_lookup',
			'idx_wake_attributions_event',
			'idx_wake_attributions_identity',
			'idx_wake_attributions_identity_id',
			'idx_wake_attributions_primary_window',
			'idx_wake_event_disks_disk',
			'idx_wake_events_woken',
		]);
	});

	test('seeds exactly the user-editable settings', () => {
		const db = openMemoryDb();
		const rows = db.prepare('SELECT key, value FROM config ORDER BY key').all() as { key: string; value: string }[];
		expect(rows).toEqual([
			{ key: 'attribution_high_threshold_seconds', value: '2' },
			{ key: 'attribution_window_seconds', value: '90' },
			{ key: 'continuous_attribution_enabled', value: 'true' },
			{ key: 'continuous_retention_days', value: '7' },
			{ key: 'continuous_sample_interval_seconds', value: '10' },
			{ key: 'fatrace_enabled', value: 'true' },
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

		runMigrations(db);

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

describe('migration 29: directory listing counts (#613)', () => {
	const addDirCount = migrations.find(m => m.id === 29)!;

	test('a fresh database has dir_count on both tables', () => {
		const db = openMemoryDb();
		expect(hasColumn(db, 'wake_attributions', 'dir_count')).toBe(true);
		expect(hasColumn(db, 'io_sessions', 'dir_count')).toBe(true);
	});

	test('a second run is a no-op', () => {
		const db = openMemoryDb();
		expect(() => addDirCount.up(db)).not.toThrow();
	});

	// Upgrade from schema 28 (mask already applied): existing rows must take the
	// default, not block the ALTER.
	test('backfills dir_count = 0 on rows written before it', () => {
		const db = new Database(':memory:');
		db.exec('PRAGMA foreign_keys = ON');
		runMigrations(
			db,
			migrations.filter(m => m.id < 29),
		);
		expect(hasColumn(db, 'wake_attributions', 'dir_count')).toBe(false);
		const wakeEventId = Number(
			db.run("INSERT INTO wake_events (woken_at, pool) VALUES (300, 'pool2')").lastInsertRowid,
		);
		db.run(
			`INSERT INTO wake_attributions
         (wake_event_id, process_name, pool, write_count, first_event_at, last_event_at)
       VALUES (?, 'fictional-sync', 'pool2', 1, 299, 299)`,
			[wakeEventId],
		);
		db.run(
			"INSERT INTO io_sessions (process_name, pool, started_at, ended_at) VALUES ('fictional-sync', 'pool2', 0, 10)",
		);

		runMigrations(db);

		expect(db.prepare('SELECT dir_count FROM wake_attributions').get()).toEqual({ dir_count: 0 });
		expect(db.prepare('SELECT dir_count FROM io_sessions').get()).toEqual({ dir_count: 0 });
		expect(db.prepare('SELECT name FROM schema_migrations WHERE id = 29').get()).toEqual({
			name: 'directory listing counts (#613)',
		});
	});
});
