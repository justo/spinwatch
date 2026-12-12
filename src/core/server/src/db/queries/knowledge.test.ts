import { describe, test, expect } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { openMemoryDb } from '../index';
import { getKbDigest, dismissKbDigest } from './knowledge';
import { getKbState, KB_DIGEST_SEEN_AT } from './kbState';

// Audit rows are written by a backfill run; the digest only reads them, so the
// fixtures here construct runs and transitions directly.
function run(db: Database, opts: { at: number; from?: string | null }): number {
	return Number(
		db
			.prepare(
				`INSERT INTO kb_backfill_runs (started_at, finished_at, trigger, from_fingerprint, to_fingerprint)
         VALUES (?, ?, 'boot', ?, 'fp-new')`,
			)
			.run(opts.at, opts.at, opts.from === undefined ? 'fp-old' : opts.from).lastInsertRowid,
	);
}

function identity(db: Database, cause: string | null): number {
	return Number(
		db
			.prepare(
				`INSERT INTO attribution_identities (identity_hash, raw_process, process, known_cause, first_seen, last_seen)
         VALUES (?, 'p', 'p', ?, 0, 0)`,
			)
			.run(`h${Math.random()}`, cause).lastInsertRowid,
	);
}

function audit(
	db: Database,
	runId: number,
	identityId: number,
	old: string | null,
	next: string | null,
	rows: number,
	at = 100,
) {
	db.prepare(
		`INSERT INTO attribution_audit
       (run_id, identity_id, at, kb_fingerprint, old_cause, new_cause, rows_affected)
     VALUES (?, ?, ?, 'fp-new', ?, ?, ?)`,
	).run(runId, identityId, at, old, next, rows);
}

describe('getKbDigest', () => {
	test('an untouched database has nothing to report', () => {
		const digest = getKbDigest(openMemoryDb());
		expect(digest.empty).toBe(true);
		expect(digest.runs).toBe(0);
	});

	test('counts newly identified causes by identity and by event', () => {
		const db = openMemoryDb();
		const r = run(db, { at: 100 });
		audit(db, r, identity(db, 'truenas-middlewared'), null, 'truenas-middlewared', 1000);
		audit(db, r, identity(db, 'samba-smbd'), null, 'samba-smbd', 247);

		const digest = getKbDigest(db);
		expect(digest.identified).toEqual({ identities: 2, events: 1247 });
		expect(digest.empty).toBe(false);
	});

	test('separates re-attribution from first identification', () => {
		const db = openMemoryDb();
		const r = run(db, { at: 100 });
		audit(db, r, identity(db, 'a'), null, 'a', 5);
		audit(db, r, identity(db, 'b'), 'samba-smbd', 'b', 7);

		const digest = getKbDigest(db);
		expect(digest.identified.identities).toBe(1);
		expect(digest.reattributed).toEqual({ identities: 1, events: 7 });
	});

	test('a lost match is reported separately from progress', () => {
		const db = openMemoryDb();
		const r = run(db, { at: 100 });
		audit(db, r, identity(db, null), 'samba-smbd', null, 3);

		const digest = getKbDigest(db);
		expect(digest.lost).toEqual({ identities: 1, events: 3 });
		expect(digest.identified.identities).toBe(0);
	});

	test('the initial import is flagged rather than celebrated', () => {
		const db = openMemoryDb();
		const r = run(db, { at: 100, from: null });
		audit(db, r, identity(db, 'a'), null, 'a', 9000);

		expect(getKbDigest(db).initialImport).toBe(true);
	});

	test('a later upgrade is not an initial import', () => {
		const db = openMemoryDb();
		const r = run(db, { at: 100 });
		audit(db, r, identity(db, 'a'), null, 'a', 10);

		expect(getKbDigest(db).initialImport).toBe(false);
	});

	test('dismissal clears the digest', () => {
		const db = openMemoryDb();
		const r = run(db, { at: 100 });
		audit(db, r, identity(db, 'a'), null, 'a', 10);
		expect(getKbDigest(db).empty).toBe(false);

		dismissKbDigest(db, 200);
		expect(getKbDigest(db).empty).toBe(true);
	});

	test('missed deploys aggregate into one digest', () => {
		// Two runs since the last dismissal — the user restarted twice between
		// visits and should still see both.
		const db = openMemoryDb();
		const first = run(db, { at: 100 });
		audit(db, first, identity(db, 'a'), null, 'a', 4);
		const second = run(db, { at: 200 });
		audit(db, second, identity(db, 'b'), null, 'b', 6);

		const digest = getKbDigest(db);
		expect(digest.runs).toBe(2);
		expect(digest.identified).toEqual({ identities: 2, events: 10 });
		expect(digest.lastRunAt).toBe(200);
	});

	test('dismissal is stored as machinery, not as user-editable config', () => {
		// config is returned wholesale by GET /api/config and takes arbitrary keys
		// on PATCH. KB bookkeeping must not be reachable that way — see kb_state.
		const db = openMemoryDb();
		dismissKbDigest(db, 200);

		expect(getKbState(db, KB_DIGEST_SEEN_AT)).toBe('200');
		const leaked = db.prepare("SELECT COUNT(*) AS n FROM config WHERE key LIKE 'kb_%'").get() as { n: number };
		expect(leaked.n).toBe(0);
	});

	test('changes before the dismissal point are excluded', () => {
		const db = openMemoryDb();
		const old = run(db, { at: 100 });
		audit(db, old, identity(db, 'a'), null, 'a', 4);
		dismissKbDigest(db, 150);
		const fresh = run(db, { at: 200 });
		audit(db, fresh, identity(db, 'b'), null, 'b', 6);

		const digest = getKbDigest(db);
		expect(digest.runs).toBe(1);
		expect(digest.identified).toEqual({ identities: 1, events: 6 });
	});
});

describe('guidance updates', () => {
	function reworded(db: Database, id: string, created: number, updated: number) {
		db.prepare(
			'INSERT INTO kb_program_content (program_id, content_hash, created_at, updated_at) VALUES (?, ?, ?, ?)',
		).run(id, 'h', created, updated);
	}

	test('counts programs whose prose moved, and the rows they cover', () => {
		const db = openMemoryDb();
		reworded(db, 'truenas-middlewared', 10, 300);
		const identityId = identity(db, 'truenas-middlewared');
		for (let i = 0; i < 4; i++) {
			db.prepare(
				`INSERT INTO io_sessions
           (process_name, pool, dataset, started_at, ended_at, read_count, write_count,
            sample_count, active_seconds, open, identity_id, capture_kind)
         VALUES ('p', 'tank', 'tank/x', 1, 2, 1, 0, 1, 1, 0, ?, 'ebpf_activity')`,
			).run(identityId);
		}

		const digest = getKbDigest(db);
		expect(digest.guidanceUpdated).toEqual({ programs: 1, events: 4 });
		expect(digest.empty).toBe(false);
	});

	test('a brand-new program is not a guidance update', () => {
		// Created and updated at the same instant — first sight, not a rewording.
		const db = openMemoryDb();
		reworded(db, 'truenas-middlewared', 300, 300);
		expect(getKbDigest(db).guidanceUpdated.programs).toBe(0);
	});

	test('reworded guidance for a non-file cause counts the wakes it explains', () => {
		const db = openMemoryDb();
		reworded(db, 'zfs-scrub', 10, 300);
		db.prepare("INSERT INTO wake_events (id, woken_at, pool) VALUES (1, 100, 'tank')").run();
		const insert = db.prepare(
			`INSERT INTO wake_attributions
         (wake_event_id, process_name, pool, source, read_count, write_count,
          first_event_at, last_event_at, confidence, is_primary)
       VALUES (1, ?, 'tank', ?, 0, 0, 90, 95, 'high', 1)`,
		);
		insert.run('ZFS scrub', 'zfs');
		insert.run('ZFS scrub', 'zfs');
		insert.run('ZFS trim', 'zfs');
		insert.run('ZFS txg sync', 'txg');

		expect(getKbDigest(db).guidanceUpdated).toEqual({ programs: 1, events: 2 });
	});

	test('guidance alone is enough to render a digest', () => {
		const db = openMemoryDb();
		reworded(db, 'samba-smbd', 10, 300);
		const digest = getKbDigest(db);
		expect(digest.empty).toBe(false);
		expect(digest.identified.identities).toBe(0);
	});
});
