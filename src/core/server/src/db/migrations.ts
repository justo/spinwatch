import { repairWorkerWakes } from './repairWorkerWakes';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { matchSpec, resolveTier } from '@spinwatch/hdddb';
import { recordMarker, standbyMarkerLabel } from './queries/changeMarkers';
import { backfillRollup } from '../ioRollup/rollup';
import { maskStoredSecrets } from './maskStoredSecrets';
import { clearAlertsForRule } from './index';

// Ordered, idempotent migrations applied on boot, each id recorded in
// `schema_migrations` so it never runs twice.
//
// Migrations 1-31 are squashed into schema.sql; that was a one-time move, made
// while the only live instance was being rebuilt from empty. Append new ones
// here — never edit or reuse a shipped id, and guard every `up` so it is
// idempotent. Index names must be distinct: CREATE INDEX IF NOT EXISTS on an
// existing name is a silent no-op whatever columns it names, which is how
// #78's index on wake_attributions(identity_id) was lost.

export type Migration = {
	id: number;
	name: string;
	up: (db: Database) => void;
};

export const migrations: Migration[] = [
	{
		id: 1,
		name: 'initial schema',
		up(db) {
			const schema = readFileSync(resolve(import.meta.dir, 'schema.sql'), 'utf8');
			db.exec(schema);
		},
	},
	{
		id: 2,
		name: 'scheduled task registry (#236)',
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS scheduled_tasks (
          id             INTEGER PRIMARY KEY,
          kind           TEXT    NOT NULL,
          task_id        INTEGER NOT NULL,
          name           TEXT    NOT NULL DEFAULT '',
          pool           TEXT    NOT NULL DEFAULT '',
          datasets       TEXT    NOT NULL DEFAULT '[]',
          command        TEXT    NOT NULL DEFAULT '',
          threshold_days INTEGER,
          schedule       TEXT    NOT NULL,
          timezone       TEXT    NOT NULL,
          fingerprint    TEXT    NOT NULL,
          first_seen_at  INTEGER NOT NULL,
          last_seen_at   INTEGER NOT NULL,
          retired_at     INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_scheduled_tasks_open
          ON scheduled_tasks(kind, task_id, fingerprint) WHERE retired_at IS NULL;
      `);
		},
	},
	{
		id: 3,
		name: 'middleware jobs (#237)',
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS middleware_jobs (
          id             INTEGER PRIMARY KEY,
          job_id         INTEGER NOT NULL,
          method         TEXT    NOT NULL,
          kind           TEXT    NOT NULL,
          pool           TEXT,
          task_id        INTEGER,
          description    TEXT    NOT NULL DEFAULT '',
          state          TEXT    NOT NULL,
          started_at     INTEGER NOT NULL,
          finished_at    INTEGER,
          initiator_type TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_middleware_jobs_identity
          ON middleware_jobs(job_id, started_at);
        CREATE INDEX IF NOT EXISTS idx_middleware_jobs_started
          ON middleware_jobs(started_at);
      `);
		},
	},
	{
		id: 4,
		name: 'primary attributions by window (#169)',
		up(db) {
			db.exec(`
        CREATE INDEX IF NOT EXISTS idx_wake_attributions_primary_window
          ON wake_attributions(pool, last_event_at) WHERE is_primary = 1;
      `);
		},
	},
	{
		id: 5,
		name: 'configured HDD Standby per disk (#291)',
		up(db) {
			const columns = db.prepare('PRAGMA table_info(disks)').all() as { name: string }[];
			if (!columns.some(c => c.name === 'hdd_standby')) db.exec('ALTER TABLE disks ADD COLUMN hdd_standby TEXT');
		},
	},
	{
		id: 6,
		name: 'alert subject and surface (#291)',
		up(db) {
			const columns = new Set((db.prepare('PRAGMA table_info(alerts)').all() as { name: string }[]).map(c => c.name));
			if (!columns.has('disk_id')) db.exec('ALTER TABLE alerts ADD COLUMN disk_id INTEGER');
			if (!columns.has('pool')) db.exec('ALTER TABLE alerts ADD COLUMN pool TEXT');
			if (!columns.has('surface')) db.exec("ALTER TABLE alerts ADD COLUMN surface TEXT NOT NULL DEFAULT 'global'");
		},
	},
	{
		id: 7,
		name: 'unsupported tier for non-ATA drives (#356)',
		up(db) {
			// SQLite cannot alter a CHECK, so the table is rebuilt. Nothing references disk_states.
			const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='disk_states'").get() as {
				sql: string;
			} | null;
			if (!row || row.sql.includes("'unsupported'")) return;
			db.exec(`
        CREATE TABLE disk_states_new (
          id          INTEGER PRIMARY KEY,
          disk_id     INTEGER NOT NULL REFERENCES disks(id) ON DELETE CASCADE,
          raw_state   TEXT NOT NULL,
          tier        TEXT NOT NULL CHECK(tier IN ('spinning', 'low_power', 'sleep', 'unreadable', 'unsupported')),
          recorded_at INTEGER NOT NULL
        );
        INSERT INTO disk_states_new (id, disk_id, raw_state, tier, recorded_at)
          SELECT id, disk_id, raw_state, tier, recorded_at FROM disk_states;
        DROP TABLE disk_states;
        ALTER TABLE disk_states_new RENAME TO disk_states;
        CREATE INDEX IF NOT EXISTS idx_disk_states_lookup ON disk_states(disk_id, recorded_at DESC);
      `);
		},
	},
	{
		id: 8,
		name: 'SMB clients connected at wake detection (#239)',
		up(db) {
			// A sample row with no sessions is "nobody connected"; no sample row is "not known".
			db.exec(`
        CREATE TABLE IF NOT EXISTS wake_smb_samples (
          wake_event_id INTEGER PRIMARY KEY REFERENCES wake_events(id) ON DELETE CASCADE,
          sampled_at    INTEGER NOT NULL,
          error         TEXT
        );
        CREATE TABLE IF NOT EXISTS wake_smb_sessions (
          wake_event_id INTEGER NOT NULL REFERENCES wake_smb_samples(wake_event_id) ON DELETE CASCADE,
          session_id    TEXT    NOT NULL,
          username      TEXT    NOT NULL DEFAULT '',
          machine       TEXT    NOT NULL DEFAULT '',
          addresses     TEXT    NOT NULL DEFAULT '[]',
          PRIMARY KEY (wake_event_id, session_id)
        );
      `);
		},
	},
	{
		id: 9,
		name: 'audit names the matched signature by id (#219)',
		up(db) {
			// The old positional values cannot be mapped to ids reliably, and pre-release audit history is disposable.
			const columns = db.prepare('PRAGMA table_info(attribution_audit)').all() as { name: string; type: string }[];
			if (columns.find(c => c.name === 'matched_signature')?.type === 'TEXT') return;
			db.exec(`
        ALTER TABLE attribution_audit DROP COLUMN matched_signature;
        ALTER TABLE attribution_audit ADD COLUMN matched_signature TEXT;
      `);
		},
	},
	{
		id: 10,
		name: 'pools the operator stopped monitoring (#143)',
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS disabled_pools (
          pool        TEXT PRIMARY KEY,
          disabled_at INTEGER NOT NULL DEFAULT (unixepoch())
        );
      `);
		},
	},
	{
		id: 11,
		name: 'configured APM and reported EPC timers per disk (#20)',
		up(db) {
			const columns = new Set((db.prepare('PRAGMA table_info(disks)').all() as { name: string }[]).map(c => c.name));
			if (!columns.has('adv_power_mgmt')) db.exec('ALTER TABLE disks ADD COLUMN adv_power_mgmt TEXT');
			if (!columns.has('epc')) db.exec('ALTER TABLE disks ADD COLUMN epc TEXT');
		},
	},
	{
		id: 12,
		name: 'recompute disk_states tiers after the unlisted-state fix (#396)',
		up(db) {
			// A tier is derived from raw_state and the drive's model alone, so history can be re-derived.
			const update = db.prepare('UPDATE disk_states SET tier = ? WHERE disk_id = ? AND raw_state = ? AND tier <> ?');
			const pairs = db
				.prepare(
					"SELECT DISTINCT s.disk_id, d.model, s.raw_state FROM disk_states s JOIN disks d ON d.id = s.disk_id WHERE s.raw_state <> 'UNMONITORED'",
				)
				.all() as { disk_id: number; model: string | null; raw_state: string }[];
			for (const p of pairs) {
				const tier = resolveTier(p.raw_state, matchSpec(p.model));
				update.run(tier, p.disk_id, p.raw_state, tier);
			}
		},
	},
	{
		id: 13,
		name: 'platter I/O per drive per minute (#402)',
		up(db) {
			// No row is "not sampled"; a row of zeroes is a measured idle minute.
			// Keyed time-first: the timeline reads every drive across a window.
			db.exec(`
        CREATE TABLE IF NOT EXISTS platter_io (
          bucket_start    INTEGER NOT NULL,
          disk_id         INTEGER NOT NULL REFERENCES disks(id) ON DELETE CASCADE,
          reset           INTEGER NOT NULL DEFAULT 0,
          reads           INTEGER NOT NULL DEFAULT 0,
          writes          INTEGER NOT NULL DEFAULT 0,
          sectors_read    INTEGER NOT NULL DEFAULT 0,
          sectors_written INTEGER NOT NULL DEFAULT 0,
          io_ticks        INTEGER NOT NULL DEFAULT 0,
          sampled_from    INTEGER NOT NULL,
          sampled_to      INTEGER NOT NULL,
          PRIMARY KEY (bucket_start, disk_id)
        ) WITHOUT ROWID;
        INSERT OR IGNORE INTO config (key, value) VALUES ('platter_io_retention_days', '30');
      `);
		},
	},
	{
		id: 14,
		name: 'HDD Standby change time, power-poll coverage (#409)',
		up(db) {
			// NULL changed_at: unchanged since before SpinWatch recorded it. A span is a run
			// of successful /drives ticks; daemon_sessions' heartbeat runs through outages.
			const columns = new Set((db.prepare('PRAGMA table_info(disks)').all() as { name: string }[]).map(c => c.name));
			if (!columns.has('hdd_standby_changed_at'))
				db.exec('ALTER TABLE disks ADD COLUMN hdd_standby_changed_at INTEGER');
			db.exec(`
        CREATE TABLE IF NOT EXISTS power_poll_spans (
          id         INTEGER PRIMARY KEY,
          started_at INTEGER NOT NULL,
          last_at    INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_power_poll_spans_last ON power_poll_spans(last_at);
      `);
		},
	},
	{
		id: 15,
		name: 'runtime log levels (#400)',
		up(db) {
			// No row: the service's own LOG_LEVEL applies.
			db.exec(`
        CREATE TABLE IF NOT EXISTS log_levels (
          service    TEXT    PRIMARY KEY CHECK (service IN ('core', 'probe')),
          level      TEXT    NOT NULL CHECK (level IN ('debug', 'info', 'warn', 'error')),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        );
      `);
		},
	},
	{
		id: 16,
		name: 'change markers (#428)',
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS change_markers (
          id         INTEGER PRIMARY KEY,
          at         INTEGER NOT NULL,
          kind       TEXT    NOT NULL,
          source     TEXT    NOT NULL CHECK (source IN ('detected', 'applied', 'operator')),
          scope      TEXT    NOT NULL CHECK (scope IN ('system', 'pool', 'drive')),
          pool       TEXT,
          disk_id    INTEGER REFERENCES disks(id) ON DELETE CASCADE,
          label      TEXT    NOT NULL,
          detail     TEXT,
          ref        TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          CHECK ((scope = 'system' AND pool IS NULL AND disk_id IS NULL)
              OR (scope = 'pool' AND pool IS NOT NULL AND disk_id IS NULL)
              OR (scope = 'drive' AND disk_id IS NOT NULL))
        );
        CREATE INDEX IF NOT EXISTS idx_change_markers_at ON change_markers(at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_change_markers_ref ON change_markers(kind, ref) WHERE ref IS NOT NULL;
      `);
			// The old value is gone, and a stamp within a minute of the row's creation is a first report.
			const stamped = db
				.prepare(
					`SELECT d.id, d.hdd_standby, d.hdd_standby_changed_at AS at,
                  (SELECT NULLIF(pool, '') FROM pool_memberships WHERE disk_id = d.id ORDER BY joined_at DESC LIMIT 1) AS pool
             FROM disks d
            WHERE d.hdd_standby_changed_at IS NOT NULL AND d.hdd_standby IS NOT NULL
              AND d.hdd_standby_changed_at - d.created_at > 60`,
				)
				.all() as { id: number; hdd_standby: string; at: number; pool: string | null }[];
			for (const d of stamped) {
				recordMarker(db, {
					at: d.at,
					kind: 'hdd_standby_changed',
					source: 'detected',
					scope: { type: 'drive', disk_id: d.id, pool: d.pool },
					label: standbyMarkerLabel(null, d.hdd_standby),
					ref: `${d.id}:${d.at}`,
				});
			}
		},
	},
	{
		id: 17,
		name: 'remedy status (#427)',
		up(db) {
			// One row per remedy: the poll loop's last verdict and the history a lapse needs.
			db.exec(`
        CREATE TABLE IF NOT EXISTS remedy_status (
          remedy_id    TEXT    PRIMARY KEY,
          state        TEXT    NOT NULL,
          summary      TEXT    NOT NULL,
          facts        TEXT    NOT NULL,
          state_since  INTEGER NOT NULL,
          in_effect_at INTEGER,
          complete_at  INTEGER,
          loaded_seen_at INTEGER,
          in_effect    INTEGER,
          confirmed    INTEGER NOT NULL DEFAULT 0,
          checked_at   INTEGER NOT NULL
        );
      `);
		},
	},
	{
		id: 18,
		name: 'managed remedies (#430)',
		up(db) {
			// The remedy write key and the entries it created. Both survive an import
			// and clear on reset, like platform_credential (db/maintenance.ts).
			db.exec(`
        CREATE TABLE IF NOT EXISTS remedy_write_credential (
          id         INTEGER PRIMARY KEY CHECK (id = 1),
          username   TEXT    NOT NULL,
          api_key    TEXT    NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS remedy_managed (
          remedy_id   TEXT    PRIMARY KEY,
          init_ids    TEXT    NOT NULL,
          cron_ids    TEXT    NOT NULL,
          plan        TEXT    NOT NULL,
          fingerprint TEXT    NOT NULL,
          applied_at  INTEGER NOT NULL
        );
      `);
		},
	},
	{
		id: 19,
		name: 'bind managed remedies to their NAS',
		up(db) {
			const columns = (table: string) =>
				(db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name);
			if (!columns('remedy_write_credential').includes('host_id')) {
				db.exec('ALTER TABLE remedy_write_credential ADD COLUMN host_id TEXT');
			}
			if (columns('remedy_managed').includes('host_id')) return;
			db.exec(`
        ALTER TABLE remedy_managed RENAME TO remedy_managed_unbound;
        CREATE TABLE remedy_managed (
          remedy_id TEXT NOT NULL,
          host_id TEXT NOT NULL,
          init_ids TEXT NOT NULL,
          cron_ids TEXT NOT NULL,
          plan TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          applied_at INTEGER NOT NULL,
          PRIMARY KEY (remedy_id, host_id)
        );
        INSERT INTO remedy_managed SELECT remedy_id, '', init_ids, cron_ids, plan, fingerprint, applied_at
          FROM remedy_managed_unbound;
        DROP TABLE remedy_managed_unbound;
      `);
		},
	},
	{
		// Existing keys become read-only, by decision on #496.
		id: 20,
		name: 'api key access',
		up(db) {
			const columns = (db.query('PRAGMA table_info(api_keys)').all() as { name: string }[]).map(c => c.name);
			if (columns.includes('access')) return;
			db.exec(
				"ALTER TABLE api_keys ADD COLUMN access TEXT NOT NULL DEFAULT 'read' CHECK (access IN ('read', 'write'))",
			);
		},
	},
	{
		// Cookies issued before this carry no session id, so everyone signs in once (#492).
		id: 21,
		name: 'sessions',
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          id_hash TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL DEFAULT (unixepoch())
        )
      `);
		},
	},
	{
		// Unused since #489: the probe dials only this NAS, so the address binds nothing.
		id: 22,
		name: 'bind the write key to its address',
		up(db) {
			const columns = (db.query('PRAGMA table_info(remedy_write_credential)').all() as { name: string }[]).map(
				c => c.name,
			);
			if (columns.includes('address')) return;
			db.exec(`
        ALTER TABLE remedy_write_credential ADD COLUMN address TEXT;
      `);
		},
	},
	{
		// Its own state table rather than `config`, for the reason kb_state has one.
		id: 23,
		name: 're-derived power tiers and what each run moved (#512)',
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS hdddb_state (
          key        TEXT PRIMARY KEY,
          value      TEXT NOT NULL,
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        );
        CREATE TABLE IF NOT EXISTS tier_rederive_runs (
          id               INTEGER PRIMARY KEY,
          at               INTEGER NOT NULL,
          from_fingerprint TEXT,
          to_fingerprint   TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tier_rederive_changes (
          id           INTEGER PRIMARY KEY,
          run_id       INTEGER NOT NULL REFERENCES tier_rederive_runs(id) ON DELETE CASCADE,
          disk_id      INTEGER NOT NULL REFERENCES disks(id) ON DELETE CASCADE,
          raw_state    TEXT NOT NULL,
          old_tier     TEXT NOT NULL,
          new_tier     TEXT NOT NULL,
          rows_updated INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_tier_rederive_changes_run ON tier_rederive_changes(run_id);
      `);
		},
	},
	{
		id: 24,
		name: 'attribution relation to the primary (#299)',
		up(db) {
			const columns = (db.query('PRAGMA table_info(wake_attributions)').all() as { name: string }[]).map(c => c.name);
			if (columns.includes('relation')) return;
			db.exec(`
        ALTER TABLE wake_attributions ADD COLUMN relation TEXT
          CHECK(relation IS NULL OR relation IN ('tie', 'flush'));
      `);
		},
	},
	{
		id: 25,
		name: 'hourly busy time per drive (#564)',
		up(db) {
			// Outlives platter_io's 30 days so a month or all-time power estimate can
			// split ACTIVE-or-IDLE time by measured busy time. Pruned with disk_states.
			db.exec(`
        CREATE TABLE IF NOT EXISTS platter_busy_hourly (
          hour_start       INTEGER NOT NULL,
          disk_id          INTEGER NOT NULL REFERENCES disks(id) ON DELETE CASCADE,
          io_ticks         INTEGER NOT NULL DEFAULT 0,
          measured_seconds INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (disk_id, hour_start)
        ) WITHOUT ROWID;
        INSERT OR IGNORE INTO platter_busy_hourly (hour_start, disk_id, io_ticks, measured_seconds)
          SELECT (bucket_start / 3600) * 3600, disk_id, SUM(io_ticks), SUM(reset = 0) * 60
            FROM platter_io GROUP BY disk_id, bucket_start / 3600;
      `);
		},
	},
	{
		id: 26,
		name: 'hourly IO per pool and process (#564)',
		up(db) {
			// io_sessions keeps 7 days; this keeps IO attribution for as long as power
			// history. Pruned with disk_states by retention_days.
			db.exec(`
        CREATE TABLE IF NOT EXISTS io_rollup_hourly (
          pool           TEXT NOT NULL,
          hour_start     INTEGER NOT NULL,
          proc_key       TEXT NOT NULL,
          identity_id    INTEGER,
          process_name   TEXT NOT NULL,
          active_seconds REAL NOT NULL DEFAULT 0,
          read_count     REAL NOT NULL DEFAULT 0,
          write_count    REAL NOT NULL DEFAULT 0,
          sessions       INTEGER NOT NULL DEFAULT 0,
          last_at        INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (pool, hour_start, proc_key)
        ) WITHOUT ROWID;
      `);
			backfillRollup(db);
		},
	},
	{
		id: 27,
		name: 'UI preferences (#605)',
		up(db) {
			// Its own table, not `config`: that is served wholesale and validates every key
			// as an operator setting, and these are JSON blobs the UI owns.
			db.exec(`
        CREATE TABLE IF NOT EXISTS ui_preferences (
          key        TEXT PRIMARY KEY,
          value      TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        ) WITHOUT ROWID;
      `);
		},
	},
	{
		id: 28,
		name: 'mask credentials in stored command lines (#608)',
		up(db) {
			maskStoredSecrets(db);
		},
	},
	{
		id: 29,
		name: 'Wake event paging indexes (#630)',
		up(db) {
			// idx_wake_events_woken becomes a redundant prefix of the first; dropping it is a separate decision.
			db.exec(`
        CREATE INDEX IF NOT EXISTS idx_wake_events_woken_id ON wake_events(woken_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_wake_events_pool_woken_id ON wake_events(pool, woken_at DESC, id DESC);
      `);
		},
	},
	{
		id: 30,
		name: 'eBPF wake and activity provenance',
		up(db) {
			const wakes = db.query('PRAGMA table_info(wake_events)').all() as { name: string }[];
			if (!wakes.some(c => c.name === 'attribution_status')) {
				db.exec(
					"ALTER TABLE wake_events ADD COLUMN attribution_status TEXT CHECK(attribution_status IN ('confirmed', 'unavailable', 'unresolved'))",
				);
			}
			const states = db.query('PRAGMA table_info(disk_states)').all() as { name: string }[];
			if (!states.some(c => c.name === 'checked_at')) {
				db.exec('ALTER TABLE disk_states ADD COLUMN checked_at INTEGER');
			}
			const sessions = db.query('PRAGMA table_info(io_sessions)').all() as { name: string }[];
			if (!sessions.some(c => c.name === 'capture_kind')) {
				db.exec(
					"ALTER TABLE io_sessions ADD COLUMN capture_kind TEXT NOT NULL DEFAULT 'fanotify' CHECK(capture_kind IN ('fanotify', 'ebpf_activity', 'ebpf_io'))",
				);
			}
		},
	},
	{
		id: 31,
		name: 'requested enhanced tracing (#654)',
		up(db) {
			db.exec(`CREATE TABLE IF NOT EXISTS enhanced_tracing (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
			)`);
		},
	},
	{
		id: 32,
		name: 'eBPF capture coverage by stream and pool, legacy activity in the hourly rollup',
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS capture_spans (
          id         INTEGER PRIMARY KEY,
          pool       TEXT NOT NULL,
          stream     TEXT NOT NULL CHECK(stream IN ('activity', 'reads', 'writers')),
          started_at INTEGER NOT NULL,
          last_at    INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_capture_spans_pool_last ON capture_spans(pool, stream, last_at);
      `);
			const rollup = db.query('PRAGMA table_info(io_rollup_hourly)').all() as { name: string }[];
			if (!rollup.some(c => c.name === 'legacy_seconds')) {
				// Every rollup row so far came from file events: released builds had no other capture.
				db.exec('ALTER TABLE io_rollup_hourly ADD COLUMN legacy_seconds REAL NOT NULL DEFAULT 0');
				db.exec('UPDATE io_rollup_hourly SET legacy_seconds = active_seconds');
			}
		},
	},
	{
		id: 33,
		name: 'eBPF-only capture: retire the watch-path rule and fanotify config (#687)',
		up(db) {
			// A rule leaving the registry orphans its active alerts unless swept (#125).
			clearAlertsForRule(db, 'attribution_no_paths');
			db.exec("DELETE FROM config WHERE key IN ('daemon_fatrace_paths', 'attribution_high_threshold_seconds')");
		},
	},
	{
		id: 34,
		name: 'eBPF-only capture: drop the fatrace toggle and pool-access snapshot (#687)',
		up(db) {
			db.exec("DELETE FROM config WHERE key IN ('fatrace_enabled', 'pool_access')");
		},
	},
	{
		id: 35,
		name: 'purge fanotify-era history (#687)',
		up(db) {
			// Purged, not migrated: file-event causes and span estimates do not compare with eBPF's.
			// A wake from before eBPF keeps its power history and loses every cause.
			db.exec(`
        DELETE FROM wake_attributions
         WHERE source = 'file'
            OR wake_event_id IN (SELECT id FROM wake_events WHERE attribution_status IS NULL);
        UPDATE wake_events SET attribution_status = 'unavailable' WHERE attribution_status IS NULL;
        DELETE FROM io_sessions WHERE capture_kind = 'fanotify';
        DELETE FROM change_markers WHERE kind = 'capture_changed';
        DELETE FROM config WHERE key = 'capture_backend';
      `);
			const rollup = db.query('PRAGMA table_info(io_rollup_hourly)').all() as { name: string }[];
			if (rollup.some(c => c.name === 'legacy_seconds')) {
				// An hour holding any pre-eBPF time goes whole, eBPF share and all: it cannot be split.
				db.exec('DELETE FROM io_rollup_hourly WHERE legacy_seconds > 0');
				db.exec('ALTER TABLE io_rollup_hourly DROP COLUMN legacy_seconds');
			}
			db.exec(`
        DELETE FROM attribution_identities
         WHERE id NOT IN (SELECT identity_id FROM wake_attributions WHERE identity_id IS NOT NULL)
           AND id NOT IN (SELECT identity_id FROM io_sessions WHERE identity_id IS NOT NULL)
           AND id NOT IN (SELECT identity_id FROM io_rollup_hourly WHERE identity_id IS NOT NULL);
        DELETE FROM attribution_audit WHERE identity_id NOT IN (SELECT id FROM attribution_identities);
      `);
			const identities = db.query('PRAGMA table_info(attribution_identities)').all() as { name: string }[];
			if (identities.some(c => c.name === 'sample_path')) {
				db.exec('ALTER TABLE attribution_identities DROP COLUMN sample_path');
			}
		},
	},
	{
		id: 36,
		name: 'record capture loss separately from watched time',
		up(db) {
			const spans = db.query('PRAGMA table_info(capture_spans)').all() as { name: string }[];
			if (!spans.some(c => c.name === 'generation')) {
				db.exec('ALTER TABLE capture_spans ADD COLUMN generation TEXT');
			}
			db.exec(`
        CREATE TABLE IF NOT EXISTS capture_loss_spans (
          pool       TEXT NOT NULL,
          stream     TEXT NOT NULL CHECK(stream IN ('activity', 'reads', 'writers')),
          started_at INTEGER NOT NULL,
          last_at    INTEGER NOT NULL,
          PRIMARY KEY (pool, stream, started_at, last_at)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS capture_pool_resumes (
          pool       TEXT PRIMARY KEY,
          resumed_at INTEGER NOT NULL
        ) WITHOUT ROWID;
      `);
		},
	},
	{
		id: 37,
		name: 'retain observed datasets on continuous activity sessions',
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS io_session_datasets (
          session_id INTEGER NOT NULL REFERENCES io_sessions(id) ON DELETE CASCADE,
          dataset    TEXT NOT NULL,
          last_at    INTEGER NOT NULL,
          PRIMARY KEY (session_id, dataset)
        ) WITHOUT ROWID;
      `);
		},
	},
	{
		id: 38,
		name: 'exact observed seconds for busy workload share (#704)',
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS io_activity_seconds (
          pool       TEXT NOT NULL,
          hour_start INTEGER NOT NULL,
          workload   TEXT NOT NULL,
          is_container INTEGER NOT NULL DEFAULT 0,
          seconds    BLOB NOT NULL CHECK(length(seconds) = 450),
          PRIMARY KEY (hour_start, pool, workload)
        ) WITHOUT ROWID;
      `);
			const columns = (db.query('PRAGMA table_info(io_sessions)').all() as { name: string }[]).map(c => c.name);
			if (!columns.includes('exact_activity')) {
				db.exec('ALTER TABLE io_sessions ADD COLUMN exact_activity INTEGER NOT NULL DEFAULT 0');
			}
			db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_legacy_activity ON io_sessions(ended_at)
				WHERE capture_kind = 'ebpf_activity' AND exact_activity = 0`);
		},
	},
	{ id: 39, name: 'separate internal I/O workers from wake issuers', up: repairWorkerWakes },
	{
		id: 40,
		name: 'index logical sessions apart from physical runs',
		up(db) {
			// Physical runs outnumber logical sessions over 100 to 1, and no read finds them by identity.
			db.exec(`
        CREATE INDEX IF NOT EXISTS idx_io_sessions_logical_identity
          ON io_sessions(identity_id, pool, started_at) WHERE capture_kind <> 'ebpf_io';
        CREATE INDEX IF NOT EXISTS idx_io_sessions_logical_pool
          ON io_sessions(pool, started_at) WHERE capture_kind <> 'ebpf_io';
        DROP INDEX IF EXISTS idx_io_sessions_identity;
        DROP INDEX IF EXISTS idx_io_sessions_pool_started;
        CREATE INDEX IF NOT EXISTS idx_io_sessions_physical_pool_end
          ON io_sessions(pool, ended_at) WHERE capture_kind = 'ebpf_io';
      `);
		},
	},
	{
		id: 41,
		name: 'app version tracking',
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS app_version_state (
          id      INTEGER PRIMARY KEY CHECK (id = 1),
          version TEXT NOT NULL
        );
      `);
		},
	},
	{
		id: 42,
		name: 'index sleep readings',
		up(db) {
			// Finding a drive's last sleep walked its whole history, on every alert pass, when it had never slept.
			db.exec(`
        CREATE INDEX IF NOT EXISTS idx_disk_states_sleep
          ON disk_states(disk_id, recorded_at) WHERE tier = 'sleep';
      `);
		},
	},
	{
		id: 43,
		name: 'index hourly IO by process',
		up(db) {
			// Covers the Processes reads, which otherwise walk every hour kept. History is unlimited by default.
			db.exec(`
        CREATE INDEX IF NOT EXISTS idx_io_rollup_identity
          ON io_rollup_hourly(identity_id, pool, hour_start, last_at, sessions, read_count, write_count);
      `);
		},
	},
	{
		id: 44,
		name: 'where to send alert notifications (#38)',
		up(db) {
			// Its own table because `config` is exported and served by GET /api/config; the URL is a secret.
			db.exec(`
        CREATE TABLE IF NOT EXISTS notification_target (
          id           INTEGER PRIMARY KEY CHECK (id = 1),
          url          TEXT NOT NULL,
          min_severity TEXT NOT NULL
        );
      `);
		},
	},
];

// Any recorded id this build does not define, not just ids above its newest: migrations
// have shipped out of order (8 before 7).
export function unknownMigrationIds(rows: { id: number }[], defs: Migration[] = migrations): number[] {
	const known = new Set(defs.map(m => m.id));
	return rows
		.map(r => r.id)
		.filter(id => !known.has(id))
		.sort((a, b) => a - b);
}

// One transaction, so a failure leaves the boot schema and its pre-migrate copy valid (#192).
export function runMigrations(db: Database, defs: Migration[] = migrations): void {
	db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id         INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at INTEGER NOT NULL DEFAULT (unixepoch())
    )
  `);
	db.transaction(() => {
		// Builds of develop before the eBPF merge recorded version tracking as 30, which would skip the eBPF 30.
		db.exec("UPDATE schema_migrations SET id = 41 WHERE id = 30 AND name = 'app version tracking'");
		const applied = new Set((db.prepare('SELECT id FROM schema_migrations').all() as { id: number }[]).map(r => r.id));
		const pending = defs.filter(m => !applied.has(m.id)).sort((a, b) => a.id - b.id);
		const record = db.prepare('INSERT INTO schema_migrations (id, name) VALUES (?, ?)');
		for (const m of pending) {
			m.up(db);
			record.run(m.id, m.name);
		}
	})();
}
