import { describe, test, expect } from 'bun:test';
import { insertState, openMemoryDb, registerDisk } from '../../../db';
import { recordPlatterWindow } from '../../../db/queries/platterSpans';
import type { AlertContext } from '../types';
import { quietGapShortRule } from './quietGapShort';

const NOW = Date.UTC(2026, 9, 18, 12, 0, 0) / 1000;
const M = 60;
const H = 3600;
const D = 86_400;

type Db = ReturnType<typeof openMemoryDb>;

const ctx = (db: Db): AlertContext => ({ db, config: {}, now: NOW });

function awakeDisk(db: Db, hdd_standby: string | null = '30'): number {
	const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL1', hdd_standby });
	db.prepare('UPDATE pool_memberships SET joined_at = ? WHERE disk_id = ?').run(NOW - 3 * D, id);
	insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 2 * D);
	return id;
}

// Busy blips every `everyMinutes`, quiet between, sampled throughout.
function rhythm(db: Db, disk: number, everyMinutes: number, from = NOW - D, to = NOW): void {
	for (let t = from; t < to; t += everyMinutes * M) {
		recordPlatterWindow(db, disk, 'busy', t, t + 30);
		recordPlatterWindow(db, disk, 'quiet', t + 30, Math.min(t + everyMinutes * M, to));
	}
}

function session(db: Db, name: string, at: number, writes = 1): void {
	db.prepare(
		`INSERT INTO io_sessions (process_name, pool, started_at, ended_at, write_count, open)
     VALUES (?, 'tank', ?, ?, ?, 0)`,
	).run(name, at - 10, at + 10, writes);
}

describe('quietGapShortRule', () => {
	test('a drive whose quiet gaps never reach its standby time is told the longest, and what bounded it', () => {
		const db = openMemoryDb();
		const sda = awakeDisk(db);
		// One longer gap, 02:07 to 02:18 UTC, bounded by middlewared on both sides.
		const start = Date.UTC(2026, 9, 18, 2, 7) / 1000;
		rhythm(db, sda, 5, NOW - D, start - 30);
		recordPlatterWindow(db, sda, 'busy', start - 30, start);
		recordPlatterWindow(db, sda, 'quiet', start, start + 11 * M);
		rhythm(db, sda, 5, start + 11 * M, NOW);
		session(db, 'middlewared', start - 15);
		session(db, 'middlewared', start + 11 * M + 15);

		const drafts = quietGapShortRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]).toMatchObject({ key: `disk:${sda}`, diskId: sda, pool: 'tank', surface: 'inline' });
		expect(drafts[0]!.title).toBe('Never quiet long enough to sleep');
		expect(drafts[0]!.detail).toBe(
			'Configured to spin down after 30 min of quiet. Its longest quiet gap in the last 24h was 11 min, bounded by middlewared at 02:07 UTC and middlewared at 02:18 UTC.',
		);
	});

	test('quotes bounds in the NAS timezone once the registry has named one', () => {
		const db = openMemoryDb();
		const sda = awakeDisk(db);
		rhythm(db, sda, 10);
		db.prepare(
			`INSERT INTO scheduled_tasks (kind, task_id, schedule, timezone, fingerprint, first_seen_at, last_seen_at)
       VALUES ('scrub', 1, '{}', 'America/New_York', 'x', ?, ?)`,
		).run(NOW, NOW);
		const detail = quietGapShortRule.evaluate(ctx(db))[0]!.detail!;
		expect(detail).not.toContain('UTC');
		expect(detail).toContain('unattributed I/O at');
	});

	test('silent when a gap long enough existed', () => {
		const db = openMemoryDb();
		const sda = awakeDisk(db);
		rhythm(db, sda, 40);
		expect(quietGapShortRule.evaluate(ctx(db))).toHaveLength(0);
	});

	test('silent for Always On, which standby_disabled names', () => {
		const db = openMemoryDb();
		const sda = awakeDisk(db, 'ALWAYS ON');
		rhythm(db, sda, 10);
		expect(quietGapShortRule.evaluate(ctx(db))).toHaveLength(0);
	});

	test('silent for a drive that slept in the window', () => {
		const db = openMemoryDb();
		const sda = awakeDisk(db);
		rhythm(db, sda, 10);
		insertState(db, '/dev/sda', 'STANDBY_Z', 'sleep', NOW - 5 * H);
		expect(quietGapShortRule.evaluate(ctx(db))).toHaveLength(0);
	});

	test('silent until most of the day was sampled, since unsampled time is not quiet', () => {
		const db = openMemoryDb();
		const sda = awakeDisk(db);
		rhythm(db, sda, 10, NOW - 12 * H);
		expect(quietGapShortRule.evaluate(ctx(db))).toHaveLength(0);
	});

	test('a platter busy every tick says so, with no gap to bound', () => {
		const db = openMemoryDb();
		const sda = awakeDisk(db);
		recordPlatterWindow(db, sda, 'busy', NOW - D, NOW);
		expect(quietGapShortRule.evaluate(ctx(db))[0]!.detail).toBe(
			'Configured to spin down after 30 min of quiet. In the last 24h it never went a full poll interval without disk I/O.',
		);
	});

	test('writers name a bound ahead of a heavier reader', () => {
		const db = openMemoryDb();
		const sda = awakeDisk(db);
		rhythm(db, sda, 10);
		const edge = NOW - D + 30;
		session(db, 'plex', edge, 0);
		db.prepare('UPDATE io_sessions SET read_count = 500 WHERE process_name = ?').run('plex');
		session(db, 'syncthing', edge, 2);
		expect(quietGapShortRule.evaluate(ctx(db))[0]!.detail).toContain('bounded by syncthing at');
	});
});
