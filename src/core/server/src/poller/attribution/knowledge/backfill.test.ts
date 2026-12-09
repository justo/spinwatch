import { describe, test, expect } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { openMemoryDb } from '../../../db';
import { upsertIdentity, getIdentity, type IdentityFields } from '../../../db/identities';
import { setKbState, getKbState, KB_SIGNATURE_FINGERPRINT, KB_CONTENT_FINGERPRINT } from '../../../db/queries/kbState';
import { rematchIdentities, needsRematch, contentChanged, runKbBackfillOnBoot } from './backfill';
import { signatureFingerprint, contentFingerprint } from './registry';

const NOOP_LOG = { info: () => {} };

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
		process: 'asyncio_loop',
		samplePath: '/mnt/tank/x',
		// Deliberately unjudged: the state a migrated legacy row is in.
		knownCause: null,
		kbFingerprint: '',
		...p,
	};
}

// seedUnjudged inserts an identity and clears the fingerprint the live upsert
// path stamps, so the backfill sees it as never evaluated.
function seedUnjudged(db: Database, f: IdentityFields): number {
	const id = upsertIdentity(db, f, 1000);
	db.prepare('UPDATE attribution_identities SET kb_fingerprint = NULL, known_cause = NULL WHERE id = ?').run(id);
	return id;
}

function auditFor(db: Database, identityId: number) {
	return db.prepare('SELECT * FROM attribution_audit WHERE identity_id = ? ORDER BY id').all(identityId) as {
		run_id: number | null;
		old_cause: string | null;
		new_cause: string | null;
		matched_signature: string | null;
		candidates: string | null;
		rows_affected: number;
	}[];
}

describe('rematchIdentities', () => {
	test('recognises a previously unjudged identity', () => {
		const db = openMemoryDb();
		const id = seedUnjudged(db, fields());

		const result = rematchIdentities(db, { trigger: 'manual', now: 2000 });

		expect(result.evaluated).toBe(1);
		expect(result.changed).toBe(1);
		expect(getIdentity(db, id)!.known_cause).toBe('truenas-middlewared');
		expect(getIdentity(db, id)!.kb_fingerprint).toBe(signatureFingerprint);
	});

	test('records the transition, not the evaluation', () => {
		const db = openMemoryDb();
		const id = seedUnjudged(db, fields());
		seedUnjudged(db, fields({ rawProcess: 'unknowable', commandLine: '/opt/mystery' }));

		const result = rematchIdentities(db, { trigger: 'manual', now: 2000 });

		expect(result.evaluated).toBe(2);
		expect(result.changed).toBe(1);
		// The unmatched identity was evaluated but produced no audit row.
		const all = db.prepare('SELECT COUNT(*) AS n FROM attribution_audit').get() as { n: number };
		expect(all.n).toBe(1);

		const [entry] = auditFor(db, id);
		expect(entry!.old_cause).toBeNull();
		expect(entry!.new_cause).toBe('truenas-middlewared');
		expect(entry!.matched_signature).toBe('asyncio-loop-argv');
	});

	test('a second run over unchanged data is a no-op', () => {
		const db = openMemoryDb();
		seedUnjudged(db, fields());
		rematchIdentities(db, { trigger: 'manual', now: 2000 });

		const second = rematchIdentities(db, { trigger: 'manual', now: 3000 });
		expect(second.evaluated).toBe(0);
		expect(second.changed).toBe(0);
	});

	test('an identity that matches nothing is not re-evaluated at the same fingerprint', () => {
		// The point the "permanently unmatchable" framing gets wrong: this row is
		// skipped because the verdict is already known at this KB revision, not
		// because it is written off. Change the KB and it comes back.
		const db = openMemoryDb();
		seedUnjudged(db, fields({ rawProcess: 'nothing', commandLine: '' }));
		rematchIdentities(db, { trigger: 'manual', now: 2000 });

		expect(rematchIdentities(db, { trigger: 'manual', now: 3000 }).evaluated).toBe(0);

		// Simulate the KB moving: the stale fingerprint brings the row back.
		db.exec("UPDATE attribution_identities SET kb_fingerprint = 'older-revision'");
		expect(rematchIdentities(db, { trigger: 'manual', now: 4000 }).evaluated).toBe(1);
	});

	test('a lost match is recorded', () => {
		const db = openMemoryDb();
		// Claims a cause the current KB will not confirm — a rule was narrowed.
		const id = seedUnjudged(db, fields({ rawProcess: 'nothing', commandLine: '' }));
		db.prepare("UPDATE attribution_identities SET known_cause = 'samba-smbd' WHERE id = ?").run(id);

		const result = rematchIdentities(db, { trigger: 'manual', now: 2000 });

		expect(result.changed).toBe(1);
		const [entry] = auditFor(db, id);
		expect(entry!.old_cause).toBe('samba-smbd');
		expect(entry!.new_cause).toBeNull();
	});

	test('blast radius counts the rows a change relabels', () => {
		const db = openMemoryDb();
		const id = seedUnjudged(db, fields());
		for (let i = 0; i < 3; i++) {
			db.prepare(
				`INSERT INTO io_sessions
           (process_name, pool, dataset, started_at, ended_at, read_seconds, write_seconds,
            sample_count, active_seconds, open, identity_id)
         VALUES ('asyncio_loop', 'tank', 'tank/x', 100, 200, 1, 0, 1, 100, 0, ?)`,
			).run(id);
		}

		rematchIdentities(db, { trigger: 'manual', now: 2000 });
		expect(auditFor(db, id)[0]!.rows_affected).toBe(3);
	});

	test('the run row summarises what happened', () => {
		const db = openMemoryDb();
		seedUnjudged(db, fields());
		const { runId } = rematchIdentities(db, { trigger: 'boot', now: 2000 });

		const run = db.prepare('SELECT * FROM kb_backfill_runs WHERE id = ?').get(runId) as {
			trigger: string;
			from_fingerprint: string | null;
			to_fingerprint: string;
			identities_evaluated: number;
			identities_changed: number;
			finished_at: number;
		};
		expect(run.trigger).toBe('boot');
		expect(run.from_fingerprint).toBeNull(); // first run ever
		expect(run.to_fingerprint).toBe(signatureFingerprint);
		expect(run.identities_evaluated).toBe(1);
		expect(run.identities_changed).toBe(1);
		expect(run.finished_at).toBe(2000);
	});

	test('chunking does not change the outcome', () => {
		const db = openMemoryDb();
		for (let i = 0; i < 7; i++) {
			seedUnjudged(db, fields({ commandLine: `/usr/bin/python3 /usr/local/bin/middlewared --n=${i}` }));
		}
		const result = rematchIdentities(db, { trigger: 'manual', now: 2000, chunkSize: 2 });
		expect(result.evaluated).toBe(7);
		expect(result.changed).toBe(7);

		const remaining = db
			.prepare('SELECT COUNT(*) AS n FROM attribution_identities WHERE kb_fingerprint IS NOT ?')
			.get(signatureFingerprint) as { n: number };
		expect(remaining.n).toBe(0);
	});

	test('an interrupted run resumes rather than restarting', () => {
		const db = openMemoryDb();
		for (let i = 0; i < 4; i++) {
			seedUnjudged(db, fields({ commandLine: `/usr/bin/python3 /usr/local/bin/middlewared --n=${i}` }));
		}
		// First pass handles everything; simulate a crash having left two rows stale.
		rematchIdentities(db, { trigger: 'boot', now: 2000 });
		db.exec('UPDATE attribution_identities SET kb_fingerprint = NULL WHERE id <= 2');

		const resumed = rematchIdentities(db, { trigger: 'boot', now: 3000 });
		expect(resumed.evaluated).toBe(2);
	});

	test('is a no-op on an empty database', () => {
		const db = openMemoryDb();
		const result = rematchIdentities(db, { trigger: 'boot', now: 2000 });
		expect(result.evaluated).toBe(0);
		expect(result.changed).toBe(0);
	});
});

describe('fingerprint gating', () => {
	test('a fresh database needs a re-match', () => {
		expect(needsRematch(openMemoryDb())).toBe(true);
	});

	test('a matching stored fingerprint does not', () => {
		const db = openMemoryDb();
		setKbState(db, { [KB_SIGNATURE_FINGERPRINT]: signatureFingerprint });
		expect(needsRematch(db)).toBe(false);
	});

	test('prose changes are tracked independently of matching', () => {
		const db = openMemoryDb();
		setKbState(db, {
			[KB_SIGNATURE_FINGERPRINT]: signatureFingerprint,
			[KB_CONTENT_FINGERPRINT]: 'stale-prose',
		});
		// Signatures unchanged, so no re-match — but the guidance did move.
		expect(needsRematch(db)).toBe(false);
		expect(contentChanged(db)).toBe(true);
	});

	test('boot skips the work when nothing moved, and still settles prose', () => {
		const db = openMemoryDb();
		setKbState(db, {
			[KB_SIGNATURE_FINGERPRINT]: signatureFingerprint,
			[KB_CONTENT_FINGERPRINT]: 'stale-prose',
		});
		seedUnjudged(db, fields());

		expect(runKbBackfillOnBoot(db, NOOP_LOG)).toBeNull();
		expect(contentChanged(db)).toBe(false);
		// No run row: nothing was evaluated.
		const runs = db.prepare('SELECT COUNT(*) AS n FROM kb_backfill_runs').get() as { n: number };
		expect(runs.n).toBe(0);
	});

	test('first boot creates program content rows without calling them updates', () => {
		// A brand-new program is news about recognition, not revised guidance.
		const db = openMemoryDb();
		runKbBackfillOnBoot(db, NOOP_LOG, 500);

		const rows = db.prepare('SELECT created_at, updated_at FROM kb_program_content').all() as {
			created_at: number;
			updated_at: number;
		}[];
		expect(rows.length).toBeGreaterThan(0);
		for (const r of rows) expect(r.created_at).toBe(r.updated_at);
	});

	test('reworded guidance stamps updated_at without a re-match', () => {
		const db = openMemoryDb();
		runKbBackfillOnBoot(db, NOOP_LOG, 500);
		// Simulate a release that only reworded advice: signatures unchanged, so
		// no run row should be created by the second boot.
		db.exec("UPDATE kb_program_content SET content_hash = 'stale' WHERE program_id = 'samba-smbd'");
		const runsBefore = (db.prepare('SELECT COUNT(*) AS n FROM kb_backfill_runs').get() as { n: number }).n;

		runKbBackfillOnBoot(db, NOOP_LOG, 900);

		const row = db
			.prepare("SELECT created_at, updated_at FROM kb_program_content WHERE program_id = 'samba-smbd'")
			.get() as {
			created_at: number;
			updated_at: number;
		};
		expect(row.updated_at).toBe(900);
		expect(row.created_at).toBe(500);
		expect((db.prepare('SELECT COUNT(*) AS n FROM kb_backfill_runs').get() as { n: number }).n).toBe(runsBefore);
	});

	test('a build that only adds guidance-only entries does not re-match (#182)', () => {
		const db = openMemoryDb();
		runKbBackfillOnBoot(db, NOOP_LOG, 500);
		// The previous build had programs only: no rows for the cause guidance.
		db.exec("DELETE FROM kb_program_content WHERE program_id IN ('zfs-scrub', 'zfs-txg-sync')");
		const runsBefore = (db.prepare('SELECT COUNT(*) AS n FROM kb_backfill_runs').get() as { n: number }).n;

		expect(runKbBackfillOnBoot(db, NOOP_LOG, 900)).toBeNull();

		const rows = db
			.prepare(
				"SELECT created_at, updated_at FROM kb_program_content WHERE program_id IN ('zfs-scrub', 'zfs-txg-sync')",
			)
			.all() as { created_at: number; updated_at: number }[];
		expect(rows).toEqual([
			{ created_at: 900, updated_at: 900 },
			{ created_at: 900, updated_at: 900 },
		]);
		expect((db.prepare('SELECT COUNT(*) AS n FROM kb_backfill_runs').get() as { n: number }).n).toBe(runsBefore);
	});

	test('boot runs the re-match and records both fingerprints', () => {
		const db = openMemoryDb();
		seedUnjudged(db, fields());

		const result = runKbBackfillOnBoot(db, NOOP_LOG)!;
		expect(result.changed).toBe(1);
		expect(needsRematch(db)).toBe(false);
		expect(contentChanged(db)).toBe(false);
		expect(contentFingerprint).toMatch(/^[a-f0-9]{16}$/);
	});
});

describe('kb_state isolation', () => {
	// GET /api/config returns every config row and PATCH /api/config accepts
	// arbitrary keys, so anything the KB stores there is user-writable. Writing
	// the current signature fingerprint back would make needsRematch permanently
	// false — every label frozen at its present verdict, silently, forever.
	test('no knowledge-base bookkeeping leaks into config', () => {
		const db = openMemoryDb();
		seedUnjudged(db, fields());
		runKbBackfillOnBoot(db, NOOP_LOG, 500);

		const leaked = db.prepare("SELECT key FROM config WHERE key LIKE 'kb_%'").all() as { key: string }[];
		expect(leaked).toEqual([]);
	});

	test('fingerprints round-trip through kb_state', () => {
		const db = openMemoryDb();
		runKbBackfillOnBoot(db, NOOP_LOG, 500);
		expect(needsRematch(db)).toBe(false);
		expect(contentChanged(db)).toBe(false);
	});
});
