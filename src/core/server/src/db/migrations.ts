import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// Ordered, idempotent migrations applied on boot. Each id is recorded in
// `schema_migrations` once it runs, so it never runs twice.
//
// Rules for adding a migration:
//   • Append a new entry with the next id — never edit, reorder, or remove a
//     migration that has already shipped.
//   • Make `up` idempotent. The framework guarantees a migration runs at most
//     once per DB, but live DBs that predate this framework start with an empty
//     schema_migrations table, so every migration also runs against DBs that
//     may already reflect part of its changes. Guard ALTERs with hasColumn(),
//     use CREATE … IF NOT EXISTS / INSERT OR IGNORE, and scope UPDATEs.

export type Migration = {
	id: number;
	name: string;
	up: (db: Database) => void;
};

function hasColumn(db: Database, table: string, column: string): boolean {
	const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
	return cols.some(col => col.name === column);
}

// Guards backfills touching tables a partial legacy DB might not have.
function tableExists(db: Database, table: string): boolean {
	const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
	return row !== null;
}

export const migrations: Migration[] = [
	{
		id: 1,
		name: 'initial schema',
		// The frozen v1 baseline. schema.sql is applied as-is; do not edit it for
		// new schema changes — add a new migration below instead.
		up(db) {
			const schema = readFileSync(resolve(import.meta.dir, 'schema.sql'), 'utf8');
			db.exec(schema);
		},
	},
	{
		id: 2,
		name: 'smart attrs on wake (issue #7)',
		// Fresh installs already have these from the baseline schema (no-op via the
		// guards); this migration exists to upgrade live DBs created before #7.
		up(db) {
			if (!hasColumn(db, 'wake_events', 'power_on_hours')) {
				db.exec('ALTER TABLE wake_events ADD COLUMN power_on_hours INTEGER');
			}
			if (!hasColumn(db, 'wake_events', 'load_cycle_count')) {
				db.exec('ALTER TABLE wake_events ADD COLUMN load_cycle_count INTEGER');
			}
			db.exec(
				"INSERT OR IGNORE INTO config (key, value, updated_at) VALUES ('smart_attrs_on_wake', 'false', unixepoch())",
			);
		},
	},
	{
		id: 3,
		name: 'widen stale attribution_window_seconds default',
		up(db) {
			// Shipped as 5s, too narrow for a 30s poll interval (~83% unattributed
			// wakes). Only the old default is touched; user-set values are preserved.
			db.exec("UPDATE config SET value = '90' WHERE key = 'attribution_window_seconds' AND value = '5'");
		},
	},
	{
		id: 4,
		name: 'daemon_sessions coverage table (issue #61)',
		// Records each poll-loop lifetime so the timeline can distinguish "drive
		// held one state" from "daemon was down" (a real gap). started_at on boot,
		// last_seen_at bumped by the heartbeat, ended_at stamped on graceful stop.
		// A hard kill leaves ended_at NULL; coverage then ends at last_seen_at.
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS daemon_sessions (
          id           INTEGER PRIMARY KEY,
          started_at   INTEGER NOT NULL DEFAULT (unixepoch()),
          last_seen_at INTEGER NOT NULL DEFAULT (unixepoch()),
          ended_at     INTEGER
        )
      `);
			db.exec('CREATE INDEX IF NOT EXISTS idx_daemon_sessions_time ON daemon_sessions(started_at)');
		},
	},
	{
		id: 5,
		name: 'attribution read events (issue #71)',
		// The probe now captures fanotify read (FAN_ACCESS) events as well as
		// writes. Add a read_count column and rename the write-centric timestamp
		// columns to op-neutral names. Historical rows keep read_count = 0, which
		// is accurate — only writes were observed before this migration.
		up(db) {
			if (!hasColumn(db, 'wake_attributions', 'read_count')) {
				db.exec('ALTER TABLE wake_attributions ADD COLUMN read_count INTEGER NOT NULL DEFAULT 0');
			}
			if (hasColumn(db, 'wake_attributions', 'first_write_at')) {
				db.exec('ALTER TABLE wake_attributions RENAME COLUMN first_write_at TO first_event_at');
			}
			if (hasColumn(db, 'wake_attributions', 'last_write_at')) {
				db.exec('ALTER TABLE wake_attributions RENAME COLUMN last_write_at TO last_event_at');
			}
		},
	},
	{
		id: 6,
		name: 'attribution source column (issue #71 zfs causes)',
		// Distinguishes which sensor produced an attribution: 'file' (fanotify) or
		// 'zfs' (scrub/resilver/trim). Old rows are all fanotify-derived → 'file'.
		up(db) {
			if (!hasColumn(db, 'wake_attributions', 'source')) {
				db.exec("ALTER TABLE wake_attributions ADD COLUMN source TEXT NOT NULL DEFAULT 'file'");
			}
		},
	},
	{
		id: 7,
		name: 'attribution provenance columns (issue #56)',
		// Persist *why* an attribution exists. All nullable so historical rows and
		// pre-enrichment call sites are unaffected — old wakes keep NULL provenance.
		up(db) {
			const cols: [string, string][] = [
				['raw_process_name', 'TEXT'],
				['enrichment_source', 'TEXT'],
				['dataset', 'TEXT'],
				['score', 'REAL'],
				['is_primary', 'INTEGER NOT NULL DEFAULT 0'],
			];
			for (const [name, type] of cols) {
				if (!hasColumn(db, 'wake_attributions', name)) {
					db.exec(`ALTER TABLE wake_attributions ADD COLUMN ${name} ${type}`);
				}
			}
			db.exec(
				"INSERT OR IGNORE INTO config (key, value, updated_at) VALUES ('attribution_high_threshold_seconds', '2', unixepoch())",
			);
		},
	},
	{
		id: 8,
		name: 'per-pool wake events + drop SMART recording (issue #23)',
		// Two changes that both reshape wake_events:
		//
		// 1. Per-pool wakes. SpinWatch attributes cause at pool granularity — a file
		//    event maps path → dataset → pool, never to a specific vdev or drive,
		//    because ZFS doesn't tell us which drive an I/O lands on. So a wake event
		//    now belongs to a pool and lists the drives that actually woke for it:
		//    every drive that transitioned out of sleep in the same poll tick on the
		//    same pool shares one event (its member set may be one drive or many).
		//    A new wake_event_disks join table holds that member set. Historical rows
		//    migrate 1:1 (each old per-drive wake becomes a single-member event) — we
		//    don't retroactively regroup the past.
		//
		// 2. SMART health recording is removed entirely (power_on_hours,
		//    load_cycle_count, smart_attrs_on_wake) — SpinWatch monitors sleep/wake,
		//    not drive health, and other SMART tools cover that. The columns are
		//    dropped from wake_events and the config key removed.
		//
		// Idempotent: the destructive reshape is guarded on wake_events.disk_id still
		// existing.
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS wake_event_disks (
          wake_event_id INTEGER NOT NULL REFERENCES wake_events(id) ON DELETE CASCADE,
          disk_id       INTEGER NOT NULL REFERENCES disks(id) ON DELETE CASCADE,
          PRIMARY KEY (wake_event_id, disk_id)
        )
      `);
			db.exec('CREATE INDEX IF NOT EXISTS idx_wake_event_disks_disk ON wake_event_disks(disk_id)');

			// The grouping key, previously derived by joining the single disk's active
			// membership. Storing it on the event lets a wake stand on its own pool.
			if (!hasColumn(db, 'wake_events', 'pool')) {
				db.exec("ALTER TABLE wake_events ADD COLUMN pool TEXT NOT NULL DEFAULT ''");
			}

			if (hasColumn(db, 'wake_events', 'disk_id')) {
				// Move each existing wake into the join table as a single-member event.
				db.exec(`
          INSERT OR IGNORE INTO wake_event_disks (wake_event_id, disk_id)
          SELECT id, disk_id FROM wake_events
        `);
				// Backfill the pool the old query would have displayed: the disk's
				// current active membership. Skipped if pool_memberships is absent (a
				// partial legacy DB) — those rows keep pool=''.
				if (tableExists(db, 'pool_memberships')) {
					db.exec(`
            UPDATE wake_events SET pool = COALESCE(
              (SELECT pool FROM pool_memberships
               WHERE disk_id = wake_events.disk_id AND left_at IS NULL), '')
            WHERE pool = ''
          `);
				}
				// Drop the now-redundant per-disk columns. disk_id is referenced by the
				// lookup index, so that index goes first; the SMART columns are dropped
				// outright (the feature is gone, not relocated).
				db.exec('DROP INDEX IF EXISTS idx_wake_events_lookup');
				db.exec('ALTER TABLE wake_events DROP COLUMN disk_id');
				if (hasColumn(db, 'wake_events', 'power_on_hours')) {
					db.exec('ALTER TABLE wake_events DROP COLUMN power_on_hours');
				}
				if (hasColumn(db, 'wake_events', 'load_cycle_count')) {
					db.exec('ALTER TABLE wake_events DROP COLUMN load_cycle_count');
				}
			}
			db.exec('CREATE INDEX IF NOT EXISTS idx_wake_events_woken ON wake_events(woken_at DESC)');

			// Retire the SMART-on-wake setting.
			db.exec("DELETE FROM config WHERE key = 'smart_attrs_on_wake'");
		},
	},
	{
		id: 9,
		name: 'continuous IO attribution sessions (issue #84)',
		// Wake-independent attribution. Where a wake_event is a single labelled
		// instant (activity crossed a power-state threshold), an io_session is a
		// ranged interval: a contiguous run of IO from one identity
		// (process_name + container + pool), coalesced across short idle gaps. One
		// row per activity session, not per event or per fixed time-bucket, so DB
		// size scales with active-identity cardinality (tens), not IO throughput.
		//
		// `open` is 1 while the session is live (upserted in place each flush that
		// sees new activity) and 0 once an idle gap finalizes it. Its own, shorter
		// retention than wakes — this is dense, diagnostic data.
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS io_sessions (
          id             INTEGER PRIMARY KEY,
          process_name   TEXT NOT NULL,
          container_id   TEXT NOT NULL DEFAULT '',
          container_name TEXT NOT NULL DEFAULT '',
          pool           TEXT NOT NULL DEFAULT '',
          dataset        TEXT,
          started_at     INTEGER NOT NULL,
          ended_at       INTEGER NOT NULL,
          read_count     INTEGER NOT NULL DEFAULT 0,
          write_count    INTEGER NOT NULL DEFAULT 0,
          sample_count   INTEGER NOT NULL DEFAULT 0,
          active_seconds INTEGER NOT NULL DEFAULT 0,
          open           INTEGER NOT NULL DEFAULT 1
        )
      `);
			db.exec('CREATE INDEX IF NOT EXISTS idx_io_sessions_pool_started ON io_sessions(pool, started_at)');
			db.exec('CREATE INDEX IF NOT EXISTS idx_io_sessions_ended ON io_sessions(ended_at)');
			// Find the live session for an identity on each flush without a table scan.
			db.exec('CREATE INDEX IF NOT EXISTS idx_io_sessions_open ON io_sessions(open) WHERE open = 1');

			// Defaults off: feature adds no overhead until explicitly enabled.
			const cfg: [string, string][] = [
				['continuous_attribution_enabled', 'false'],
				['continuous_sample_interval_seconds', '10'],
				['session_gap_seconds', '120'],
				['continuous_retention_days', '7'],
			];
			for (const [k, v] of cfg) {
				db.prepare('INSERT OR IGNORE INTO config (key, value, updated_at) VALUES (?, ?, unixepoch())').run(k, v);
			}
		},
	},
	{
		id: 10,
		name: 'attribution detail column (issue #71 source detail)',
		// Free-text, source-specific summary for a non-file attribution: the txg
		// number + bytes flushed for a txg cause, the unit + sample log line for a
		// journal cause. Nullable — file/zfs attributions and historical rows keep
		// NULL. Purely for display; nothing keys off it.
		up(db) {
			if (!hasColumn(db, 'wake_attributions', 'detail')) {
				db.exec('ALTER TABLE wake_attributions ADD COLUMN detail TEXT');
			}
		},
	},
	{
		id: 11,
		name: 'api_keys table (DB-backed API tokens)',
		// User-managed API tokens created from the Settings page. Only a SHA-256
		// hash of each token is stored — the plaintext is shown once at creation
		// and never persisted. `prefix` is the leading, non-secret slice of the
		// token kept purely so the UI can identify a key in the list.
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS api_keys (
          id           INTEGER PRIMARY KEY,
          name         TEXT NOT NULL,
          prefix       TEXT NOT NULL,
          key_hash     TEXT NOT NULL,
          created_at   INTEGER NOT NULL DEFAULT (unixepoch()),
          last_used_at INTEGER
        )
      `);
			db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash)');
		},
	},
	{
		id: 12,
		name: 'alerts system (issue #116)',
		// User-facing alerts surfaced on the dashboard's Alerts panel. Two sources
		// write here: the alerts engine (rule-derived, auto-raised/cleared) and code
		// raising imperatively (e.g. a drive identity change under a live path). A
		// stable `key` dedups a recurring condition to one row — re-firing bumps
		// updated_at instead of inserting a duplicate. cleared_at IS NULL = active;
		// acked_at IS NULL = unacknowledged.
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS alerts (
          id         INTEGER PRIMARY KEY,
          key        TEXT NOT NULL UNIQUE,
          rule       TEXT NOT NULL,
          severity   TEXT NOT NULL,
          title      TEXT NOT NULL,
          detail     TEXT,
          context    TEXT,
          raised_at  INTEGER NOT NULL DEFAULT (unixepoch()),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
          acked_at   INTEGER,
          cleared_at INTEGER
        )
      `);
			// The panel reads active alerts first; a partial index keeps that lookup
			// off a full scan as cleared rows accumulate.
			db.exec('CREATE INDEX IF NOT EXISTS idx_alerts_active ON alerts(raised_at DESC) WHERE cleared_at IS NULL');
		},
	},
	{
		id: 13,
		name: 'disks.last_seen_at (drive-vanished detection, issue #126)',
		// When the probe last reported this disk — stamped by registerDisk every
		// poll tick. The drive_vanished alert rule fires when a disk with an open
		// pool membership goes stale. Backfilled to migration time (not NULL) on
		// purpose: a drive that is already gone then goes stale and alerts, instead
		// of sitting invisible forever under a never-stamped NULL.
		up(db) {
			if (!hasColumn(db, 'disks', 'last_seen_at')) {
				db.exec('ALTER TABLE disks ADD COLUMN last_seen_at INTEGER');
				db.exec('UPDATE disks SET last_seen_at = unixepoch() WHERE last_seen_at IS NULL');
			}
		},
	},
	{
		id: 14,
		name: 'alerts.last_declared_at (clear hysteresis, issue #125)',
		// When a rule last declared this alert wanted-active. raiseAlert stamps it
		// on every declaration (including idempotent no-ops); the engine clears an
		// undeclared alert only once this has gone stale for a dwell window, so a
		// condition hovering at a threshold can't flap raise/clear/ack.
		up(db) {
			if (!hasColumn(db, 'alerts', 'last_declared_at')) {
				db.exec('ALTER TABLE alerts ADD COLUMN last_declared_at INTEGER');
				db.exec('UPDATE alerts SET last_declared_at = updated_at WHERE last_declared_at IS NULL');
			}
		},
	},
	{
		id: 15,
		name: 'index for the io_session ↔ wake attribution join',
		// queryIoSessions asks, per session, whether a primary wake attribution
		// shares its identity and overlaps its span (the `woke_disk` flag). Without
		// this the EXISTS scans wake_attributions once per session row; the existing
		// index is on wake_event_id, which that subquery never filters by.
		up(db) {
			db.exec(`
        CREATE INDEX IF NOT EXISTS idx_wake_attributions_identity
        ON wake_attributions(pool, process_name, last_event_at)
        WHERE is_primary = 1
      `);
		},
	},
	{
		id: 16,
		name: 'auth_state (session-signing secret that survives redeploys)',
		// Internal auth material, generated on first boot and reused forever after,
		// so sessions stay valid across restarts and container replacements without
		// anyone having to set AUTH_SECRET by hand. Deliberately NOT in `config`:
		// that table is served wholesale by GET /api/config and writable via PATCH,
		// which would hand the cookie-signing secret to every API-key holder.
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS auth_state (
          key        TEXT PRIMARY KEY,
          value      TEXT NOT NULL,
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        )
      `);
		},
	},
	{
		id: 17,
		name: 'attribution identities (issue #78 knowledge base)',
		// Normalises "who touched the pool" out of wake_attributions and io_sessions
		// into one row per distinct identity, referenced by both.
		//
		// Two things this buys, neither of them cosmetic:
		//
		//   Re-matching after a knowledge-base change touches hundreds of identity
		//   rows instead of millions of attribution rows, so the backfill stays
		//   trivial however high retention is set.
		//
		//   command_line — the field most KB signatures key on — is stored once per
		//   identity rather than duplicated onto every row, which is what makes
		//   storing it affordable at all.
		//
		// Existing rows are mapped onto identities built from what they actually
		// carry. They have no stored command_line (it was previously used in the
		// pipeline and discarded), so cmdline-anchored signatures cannot recognise
		// them retroactively — historical rows keep whatever name they were saved
		// with, and only new activity gets the richer match.
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS attribution_identities (
          id             INTEGER PRIMARY KEY,
          identity_hash  TEXT NOT NULL UNIQUE,   -- over the captured fields only
          raw_process    TEXT NOT NULL DEFAULT '',
          process        TEXT NOT NULL DEFAULT '',  -- enriched display name (derived)
          command_line   TEXT NOT NULL DEFAULT '',
          parent_process TEXT NOT NULL DEFAULT '',
          container_id   TEXT NOT NULL DEFAULT '',
          container_name TEXT NOT NULL DEFAULT '',
          runtime        TEXT NOT NULL DEFAULT '',
          user_id        INTEGER,
          sample_path    TEXT NOT NULL DEFAULT '',  -- representative, not exhaustive
          known_cause    TEXT,                      -- KB program id, NULL = no match
          kb_fingerprint TEXT,                      -- which KB revision decided that
          first_seen     INTEGER NOT NULL,
          last_seen      INTEGER NOT NULL
        )
      `);
			// The backfill selects on fingerprint staleness; the digest counts by cause.
			db.exec('CREATE INDEX IF NOT EXISTS idx_identities_kb ON attribution_identities(kb_fingerprint)');
			db.exec('CREATE INDEX IF NOT EXISTS idx_identities_cause ON attribution_identities(known_cause)');

			for (const table of ['wake_attributions', 'io_sessions']) {
				if (!tableExists(db, table)) continue;
				if (!hasColumn(db, table, 'identity_id')) {
					db.exec(`ALTER TABLE ${table} ADD COLUMN identity_id INTEGER REFERENCES attribution_identities(id)`);
				}
				// Needed both for the read-path join and to measure a re-match's blast
				// radius in the audit trail.
				db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_identity ON ${table}(identity_id)`);
			}

			backfillIdentities(db);
		},
	},
	{
		id: 18,
		name: 'knowledge-base re-attribution audit (issue #78)',
		// A knowledge-base change silently rewrites the label on every historical
		// row referencing a re-matched identity. These two tables are the record of
		// that, and the only way to answer "why is this called X" or "what did the
		// upgrade actually change".
		//
		// Only *transitions* are recorded in attribution_audit — the run row already
		// proves everything was evaluated, so storing no-change rows would just
		// accumulate noise with every deploy.
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS kb_backfill_runs (
          id                   INTEGER PRIMARY KEY,
          started_at           INTEGER NOT NULL,
          finished_at          INTEGER,
          trigger              TEXT NOT NULL,   -- 'boot' | 'manual'
          from_fingerprint     TEXT,            -- NULL on the very first run
          to_fingerprint       TEXT NOT NULL,
          identities_evaluated INTEGER NOT NULL DEFAULT 0,
          identities_changed   INTEGER NOT NULL DEFAULT 0
        )
      `);
			db.exec(`
        CREATE TABLE IF NOT EXISTS attribution_audit (
          id                INTEGER PRIMARY KEY,
          run_id            INTEGER REFERENCES kb_backfill_runs(id) ON DELETE CASCADE,
          identity_id       INTEGER NOT NULL REFERENCES attribution_identities(id) ON DELETE CASCADE,
          at                INTEGER NOT NULL,
          kb_fingerprint    TEXT NOT NULL,
          old_cause         TEXT,              -- NULL = was unrecognised
          new_cause         TEXT,              -- NULL = lost a match; worth noticing
          matched_signature INTEGER,           -- which signature fired
          candidates        TEXT,              -- JSON [{id,specificity}] when >1 matched
          rows_affected     INTEGER NOT NULL DEFAULT 0
        )
      `);
			// run_id drives the post-upgrade digest; identity_id answers "why is this
			// called X" for one row.
			db.exec('CREATE INDEX IF NOT EXISTS idx_attribution_audit_run ON attribution_audit(run_id)');
			db.exec('CREATE INDEX IF NOT EXISTS idx_attribution_audit_identity ON attribution_audit(identity_id)');
		},
	},
	{
		id: 19,
		name: 'knowledge-base program content tracking (issue #78 digest)',
		// Per-program hash of the *prose* — label, category, advice. Editing what we
		// say about a program never changes what it matches, so it deliberately does
		// not trigger a re-match; tracking it separately is what lets the
		// post-upgrade digest report "4 programs have updated guidance" alongside
		// "3 processes newly identified", which are genuinely different events.
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS kb_program_content (
          program_id   TEXT PRIMARY KEY,
          content_hash TEXT NOT NULL,
          created_at   INTEGER NOT NULL,
          updated_at   INTEGER NOT NULL
        )
      `);
			db.exec('CREATE INDEX IF NOT EXISTS idx_kb_program_content_updated ON kb_program_content(updated_at)');
		},
	},
	{
		id: 20,
		name: 'kb_state (knowledge-base bookkeeping out of config)',
		// The KB fingerprints and the digest-dismissal stamp are internal
		// machinery, not settings. `config` is served wholesale by GET /api/config
		// and takes arbitrary keys on PATCH, so leaving them there makes them
		// user-writable — and writing the current signature fingerprint back would
		// make needsRematch permanently false, silently freezing every label at its
		// present verdict. Same reasoning as auth_state (#170).
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS kb_state (
          key        TEXT PRIMARY KEY,
          value      TEXT NOT NULL,
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        )
      `);
			// Carry across anything an earlier build of this feature wrote into
			// config, then take the keys out of the user-facing surface.
			const moves: [string, string][] = [
				['kb_signature_fingerprint', 'signature_fingerprint'],
				['kb_content_fingerprint', 'content_fingerprint'],
				['kb_digest_seen_at', 'digest_seen_at'],
			];
			for (const [oldKey, newKey] of moves) {
				db.prepare(
					`INSERT INTO kb_state (key, value, updated_at)
             SELECT ?, value, unixepoch() FROM config WHERE key = ?
             ON CONFLICT(key) DO NOTHING`,
				).run(newKey, oldKey);
				db.prepare('DELETE FROM config WHERE key = ?').run(oldKey);
			}
		},
	},
	{
		id: 21,
		name: 'container image and compose identity on identities (issue #172)',
		// `ix-immich-pgvecto-1` is a true container name and a useless label. The
		// probe now reads the image and the two Compose labels out of the same
		// Docker inspect call it already made for the name, so an app's containers
		// can be shown as what they are: a service, and the app it belongs to.
		//
		// These are *derived* columns, alongside `process` and `sample_path`, and
		// deliberately not part of the identity hash: each is a property of the
		// container id, which the hash already covers. Hashing them could only
		// fork an identity away from itself — and keeping them out means rows
		// written by an older probe get the columns filled in on their next
		// sighting rather than being duplicated by one.
		up(db) {
			for (const column of ['container_image', 'compose_project', 'compose_service']) {
				if (!hasColumn(db, 'attribution_identities', column)) {
					db.exec(`ALTER TABLE attribution_identities ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
				}
			}
		},
	},
	{
		id: 22,
		name: "disk_states.tier accepts 'unreadable' (issue #204)",
		// A drive whose power state cannot be read is now recorded as such
		// rather than guessed at. The tier CHECK predates that fourth value, and
		// SQLite cannot alter a constraint in place — so the table is rebuilt.
		//
		// Existing rows are copied verbatim. Historical 'spinning' rows written
		// from the old ACTIVE guess are NOT rewritten: a guess and an
		// observation are indistinguishable after the fact, and inventing
		// 'unreadable' for rows that might have been real observations would
		// replace one fabrication with another.
		up(db) {
			const check = (
				db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='disk_states'").get() as
					| { sql: string }
					| undefined
			)?.sql;
			// Idempotent: nothing to do if the constraint already allows it, or
			// if the table has not been created yet (fresh DB runs schema.sql).
			if (!check || check.includes("'unreadable'")) return;

			db.exec(`
        CREATE TABLE disk_states_new (
          id          INTEGER PRIMARY KEY,
          disk_id     INTEGER NOT NULL REFERENCES disks(id) ON DELETE CASCADE,
          raw_state   TEXT NOT NULL,
          tier        TEXT NOT NULL CHECK(tier IN ('spinning', 'low_power', 'sleep', 'unreadable')),
          recorded_at INTEGER NOT NULL
        )
      `);
			db.exec('INSERT INTO disk_states_new SELECT id, disk_id, raw_state, tier, recorded_at FROM disk_states');
			db.exec('DROP TABLE disk_states');
			db.exec('ALTER TABLE disk_states_new RENAME TO disk_states');
			db.exec('CREATE INDEX IF NOT EXISTS idx_disk_states_lookup ON disk_states(disk_id, recorded_at DESC)');
		},
	},
	{
		id: 23,
		name: 'cgroup_path on identities (issue #176)',
		// The probe has captured `cgroup_path` since #53, and the web pipeline
		// discarded it in `normalize()` — so a signature could never anchor on the
		// systemd unit a process runs under, which is a stronger anchor than comm:
		// not capped at 15 characters, and unchanged when a daemon renames itself.
		//
		// Captured and hashed, unlike the container columns above (the KB matches
		// on it). Existing rows keep '' for good: the field is hashed, so their
		// next sighting mints a new identity rather than filling this in.
		up(db) {
			if (!hasColumn(db, 'attribution_identities', 'cgroup_path')) {
				db.exec("ALTER TABLE attribution_identities ADD COLUMN cgroup_path TEXT NOT NULL DEFAULT ''");
			}
		},
	},
	{
		id: 24,
		name: 'vdev state on disks (issue #209)',
		// What ZFS thinks of each drive, so the UI can show a faulted member
		// instead of a healthy-looking timeline. Kept on `disks` beside
		// `last_seen_at` because it is the same kind of value: the probe's
		// current reading, overwritten every tick, not history.
		//
		// Empty string rather than NULL for "no reading yet" — a drive with no
		// pool, a probe predating #209, or a pool whose status could not be
		// read all arrive here, and none of them mean the drive is unhealthy.
		// The UI treats '' exactly as it treats ONLINE.
		//
		// The counters are stored but never grade severity — that is decided on
		// the state string alone. They are here to be shown next to it, because
		// "FAULTED" answers what and "86 read errors" answers how bad.
		up(db) {
			for (const column of ['vdev_state', 'vdev_note']) {
				if (!hasColumn(db, 'disks', column)) {
					db.exec(`ALTER TABLE disks ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
				}
			}
			for (const column of ['vdev_read', 'vdev_write', 'vdev_cksum']) {
				if (!hasColumn(db, 'disks', column)) {
					db.exec(`ALTER TABLE disks ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
				}
			}
		},
	},
	{
		id: 25,
		name: 'maintenance_spans (issue #210)',
		// 24 is skipped: it belongs to the vdev-state branch (#209), still open.
		// Ids are claimed, never reused — two migrations sharing one id means the
		// second is skipped forever on any DB that already applied the first.
		//
		// ZFS maintenance keeps drives spinning for hours with nothing to show
		// for it: scrub and resilver have no PID and touch no files, so fanotify
		// never sees them and io_sessions can never hold them.
		//
		// Its own table rather than a synthetic io_session: maintenance has no
		// process identity, and forcing one would mean minting a fake
		// attribution_identities row — polluting a model built entirely from
		// captured /proc facts. The two are merged for rendering, not storage.
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS maintenance_spans (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          pool         TEXT    NOT NULL,
          kind         TEXT    NOT NULL,
          started_at   INTEGER NOT NULL,
          ended_at     INTEGER,
          last_seen_at INTEGER NOT NULL
        )
      `);
			// One open span per (pool, kind) is the invariant the recorder relies
			// on to decide between "extend" and "open a new one".
			db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_maintenance_open
          ON maintenance_spans (pool, kind) WHERE ended_at IS NULL
      `);
			db.exec(`
        CREATE INDEX IF NOT EXISTS idx_maintenance_window
          ON maintenance_spans (started_at, ended_at)
      `);
		},
	},
	{
		id: 26,
		name: 'platform_credential (issue #242)',
		// Not in `config`: that table is served wholesale by GET /api/config and
		// takes arbitrary keys on PATCH. Recoverable storage is forced, not
		// chosen — core replays the key to the probe on every reconnect.
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS platform_credential (
          id              INTEGER PRIMARY KEY CHECK (id = 1),
          host            TEXT    NOT NULL,
          username        TEXT    NOT NULL,
          api_key         TEXT    NOT NULL,
          tls_skip_verify INTEGER NOT NULL DEFAULT 1,
          auth_mechanism  TEXT    NOT NULL DEFAULT 'auto',
          updated_at      INTEGER NOT NULL DEFAULT (unixepoch()),
          -- Bumped per save. updated_at cannot serve as the revision the pusher
          -- compares against: unixepoch() cannot separate two saves in one second.
          revision        INTEGER NOT NULL DEFAULT 1
        )
      `);
		},
	},
	{
		id: 27,
		name: 'admin_account (issue #243)',
		// The admin account is the DB's now, not the environment's: auth is
		// mandatory, and AUTH_USERNAME/AUTH_PASSWORD are first-boot seeds that
		// create this row. Its own table rather than a row in `auth_state`,
		// because a password hash is not a key/value scrap and the setup flow
		// needs to ask a single question of it: does one exist yet?
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS admin_account (
          id            INTEGER PRIMARY KEY CHECK (id = 1),
          username      TEXT    NOT NULL,
          password_hash TEXT    NOT NULL,
          created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
          updated_at    INTEGER NOT NULL DEFAULT (unixepoch())
        )
      `);
		},
	},
	{
		id: 28,
		name: 'dataset_attachments (issue #235)',
		// Time-bounded like pool_memberships rather than snapshotted onto every
		// attribution row: a renamed task closes one row and opens another
		// instead of rewriting history it was never part of.
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS dataset_attachments (
          id            INTEGER PRIMARY KEY,
          dataset       TEXT    NOT NULL,
          path          TEXT    NOT NULL DEFAULT '',
          type          TEXT    NOT NULL,          -- delegate title, e.g. "SMB Share"
          service       TEXT    NOT NULL DEFAULT '', -- middleware service, '' when it has none
          names         TEXT    NOT NULL,          -- JSON array of the operator's own names
          first_seen_at INTEGER NOT NULL DEFAULT (unixepoch()),
          last_seen_at  INTEGER NOT NULL DEFAULT (unixepoch()),
          retired_at    INTEGER                    -- NULL while still configured
        )
      `);
			// Re-seeing an attachment must touch last_seen_at, not mint a row.
			db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_dataset_attachments_open
          ON dataset_attachments (dataset, type, service, names)
          WHERE retired_at IS NULL
      `);
			db.exec('CREATE INDEX IF NOT EXISTS idx_dataset_attachments_dataset ON dataset_attachments (dataset)');
		},
	},
	{
		id: 29,
		name: 'one open pool membership per device (issue #60)',
		// The schema enforced one open membership per *disk* but not per
		// *device*, so a new drive taking over a departed one's /dev/sdX left two
		// open rows on that path and getDiskIdByDevice picked between them with
		// .get(). Making it an index turns a silent mis-attribution into a write
		// that fails loudly.
		//
		// Existing duplicates have to go first or the index cannot be created.
		// The newest membership wins: it is the one describing the drive that is
		// actually there now.
		up(db) {
			db.exec(`
        UPDATE pool_memberships SET left_at = unixepoch()
        WHERE left_at IS NULL AND id NOT IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY device ORDER BY joined_at DESC, id DESC) AS rank
            FROM pool_memberships WHERE left_at IS NULL
          ) WHERE rank = 1
        )
      `);
			db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_membership_per_device
          ON pool_memberships (device) WHERE left_at IS NULL
      `);
		},
	},
	{
		id: 30,
		name: 'vdev_state_history (#209 as history, not a current value)',
		// disks.vdev_* is the current reading, overwritten every tick and cleared
		// when a drive leaves its pool — so the record of a drive degrading is
		// erased at exactly the moment it becomes evidence. This is the
		// transition log beside it, in the shape disk_states already uses: one
		// row per change, never one per poll.
		//
		// Counter changes count as changes, not just state changes. "FAULTED"
		// is one bit; how fast cksum climbed before it is the diagnosis.
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS vdev_state_history (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          disk_id     INTEGER NOT NULL REFERENCES disks(id) ON DELETE CASCADE,
          pool        TEXT    NOT NULL DEFAULT '',
          state       TEXT    NOT NULL,
          note        TEXT    NOT NULL DEFAULT '',
          vdev_read   INTEGER NOT NULL DEFAULT 0,
          vdev_write  INTEGER NOT NULL DEFAULT 0,
          vdev_cksum  INTEGER NOT NULL DEFAULT 0,
          recorded_at INTEGER NOT NULL
        )
      `);
			db.exec(`
        CREATE INDEX IF NOT EXISTS idx_vdev_history_lookup
          ON vdev_state_history (disk_id, recorded_at DESC)
      `);
		},
	},
	{
		id: 31,
		name: 'platter I/O on wake_event_disks (#302)',
		// What the drive's platter actually completed around the wake, from
		// /proc/diskstats. Evidence attached to the wake rather than a
		// wake_attributions row: it says how much I/O happened, never who caused
		// it (#240).
		//
		// io_sampled is the load-bearing column. A drive that did nothing and a
		// drive we have no samples for both store zeroes otherwise, and the first
		// is the finding this exists for — positive evidence the wake came from
		// below the VFS — while the second is an absence. Historical rows get 0:
		// nothing was measured for them and nothing can be, the probe's ring
		// holding ~42 minutes and no more.
		up(db) {
			const columns: [string, string][] = [
				['io_sampled', 'INTEGER NOT NULL DEFAULT 0'],
				['io_reset', 'INTEGER NOT NULL DEFAULT 0'],
				['io_reads', 'INTEGER'],
				['io_writes', 'INTEGER'],
				['io_sectors_read', 'INTEGER'],
				['io_sectors_written', 'INTEGER'],
				['io_ticks', 'INTEGER'],
				// The samples that actually bracketed the window, not the bounds
				// asked for: a bracket far narrower than the window is how a reader
				// judges what a zero delta is worth.
				['io_window_from', 'INTEGER'],
				['io_window_to', 'INTEGER'],
			];
			for (const [name, type] of columns) {
				if (!hasColumn(db, 'wake_event_disks', name)) {
					db.exec(`ALTER TABLE wake_event_disks ADD COLUMN ${name} ${type}`);
				}
			}
		},
	},
];

// backfillIdentities maps pre-existing attribution rows onto identity rows.
//
// Identity is keyed on (raw_process, process, container_id, container_name) —
// everything these tables actually stored. io_sessions never had a raw process
// name, so its process_name serves as both.
//
// The mapping is applied through an indexed temp table so each source table is
// rewritten in a single pass with an indexed lookup per row, rather than one
// full scan per identity.
function backfillIdentities(db: Database): void {
	const now = Math.floor(Date.now() / 1000);

	db.exec(`
    CREATE TEMP TABLE _identity_map (
      raw_process    TEXT NOT NULL,
      process        TEXT NOT NULL,
      container_id   TEXT NOT NULL,
      container_name TEXT NOT NULL,
      identity_id    INTEGER NOT NULL
    )
  `);

	const distinct = db
		.prepare(`
      SELECT COALESCE(raw_process_name, process_name) AS raw_process,
             process_name                             AS process,
             COALESCE(container_id, '')               AS container_id,
             COALESCE(container_name, '')             AS container_name
      FROM wake_attributions
      UNION
      SELECT process_name, process_name,
             COALESCE(container_id, ''), COALESCE(container_name, '')
      FROM io_sessions
    `)
		.all() as { raw_process: string; process: string; container_id: string; container_name: string }[];

	const insertIdentity = db.prepare(
		`INSERT INTO attribution_identities
       (identity_hash, raw_process, process, container_id, container_name, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
	);
	const insertMap = db.prepare(
		'INSERT INTO _identity_map (raw_process, process, container_id, container_name, identity_id) VALUES (?, ?, ?, ?, ?)',
	);

	for (const d of distinct) {
		// Inlined rather than importing identityHash: a migration must keep
		// producing the same hashes forever. When a field is added there, add it
		// here as ''. `identities.test.ts` pins the two together; drift orphans
		// every migrated row's history.
		const hash = createHash('sha256')
			.update([d.raw_process, '', '', d.container_id, d.container_name, '', '', ''].join('\x1f'), 'utf8')
			.digest('hex')
			.slice(0, 32);

		const existing = db.prepare('SELECT id FROM attribution_identities WHERE identity_hash = ?').get(hash) as
			| { id: number }
			| undefined;
		const id =
			existing?.id ??
			Number(
				insertIdentity.run(hash, d.raw_process, d.process, d.container_id, d.container_name, now, now).lastInsertRowid,
			);

		insertMap.run(d.raw_process, d.process, d.container_id, d.container_name, id);
	}

	db.exec('CREATE INDEX _identity_map_lookup ON _identity_map (raw_process, container_id, container_name)');

	db.exec(`
    UPDATE wake_attributions SET identity_id = (
      SELECT m.identity_id FROM _identity_map m
      WHERE m.raw_process    = COALESCE(wake_attributions.raw_process_name, wake_attributions.process_name)
        AND m.container_id   = COALESCE(wake_attributions.container_id, '')
        AND m.container_name = COALESCE(wake_attributions.container_name, '')
    )
  `);
	db.exec(`
    UPDATE io_sessions SET identity_id = (
      SELECT m.identity_id FROM _identity_map m
      WHERE m.raw_process    = io_sessions.process_name
        AND m.container_id   = COALESCE(io_sessions.container_id, '')
        AND m.container_name = COALESCE(io_sessions.container_name, '')
    )
  `);

	db.exec('DROP TABLE _identity_map');
}

// runMigrations applies every migration not yet recorded in schema_migrations,
// in ascending id order, each in its own transaction so a failure leaves the DB
// at the last successfully-applied migration.
export function runMigrations(db: Database, defs: Migration[] = migrations): void {
	db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id         INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at INTEGER NOT NULL DEFAULT (unixepoch())
    )
  `);
	const applied = new Set((db.prepare('SELECT id FROM schema_migrations').all() as { id: number }[]).map(r => r.id));
	const pending = defs.filter(m => !applied.has(m.id)).sort((a, b) => a.id - b.id);
	for (const m of pending) {
		db.transaction(() => {
			m.up(db);
			db.prepare('INSERT INTO schema_migrations (id, name) VALUES (?, ?)').run(m.id, m.name);
		})();
	}
}
