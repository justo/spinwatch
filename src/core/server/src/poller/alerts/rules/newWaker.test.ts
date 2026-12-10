import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertWake, type WakeAttribution } from '../../../db';
import type { AlertContext } from '../types';
import { recordCaptureBackend } from '../../../db/queries/changeMarkers';
import { newWakerRule } from './newWaker';

const NOW = Math.floor(Date.now() / 1000);
const H = 3600;
const D = 86_400;

function ctx(db: ReturnType<typeof openMemoryDb>): AlertContext {
	return { db, config: { probe_last_contact: String(NOW - 10) }, now: NOW };
}

function wake(
	db: ReturnType<typeof openMemoryDb>,
	at: number,
	process: string,
	container = '',
	source?: WakeAttribution['source'],
): void {
	insertWake(db, {
		device: '/dev/sda',
		pool: 'tank',
		woken_at: at,
		attributions: [
			{
				process_name: process,
				source,
				container_name: container || null,
				pool: 'tank',
				read_count: 1,
				write_count: 1,
				first_event_at: at - 3,
				last_event_at: at - 1,
				confidence: 'high',
				is_primary: true,
			},
		],
	});
}

function setup(db: ReturnType<typeof openMemoryDb>): void {
	registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
	// Established history: smbd has woken the pool for two weeks.
	for (let day = 13; day >= 1; day--) wake(db, NOW - day * D, 'smbd');
}

describe('newWakerRule', () => {
	test('raises for an identity with repeated wakes and no baseline history', () => {
		const db = openMemoryDb();
		setup(db);
		for (let i = 0; i < 3; i++) wake(db, NOW - i * 2 * H - H, 'php-fpm', 'myapp');

		const drafts = newWakerRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe('tank:myapp');
		expect(drafts[0]!.title).toBe('New waker on tank: myapp');
		expect(drafts[0]!.severity).toBe('warn');
	});

	test('a long-standing waker never fires, however busy', () => {
		const db = openMemoryDb();
		setup(db);
		for (let i = 0; i < 6; i++) wake(db, NOW - i * 2 * H - H, 'smbd');
		expect(newWakerRule.evaluate(ctx(db))).toEqual([]);
	});

	test('below the wake threshold stays silent', () => {
		const db = openMemoryDb();
		setup(db);
		wake(db, NOW - 2 * H, 'php-fpm', 'myapp');
		wake(db, NOW - 4 * H, 'php-fpm', 'myapp');
		expect(newWakerRule.evaluate(ctx(db))).toEqual([]);
	});

	test('a pool without baseline-deep history stays silent (fresh install)', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		// All history is recent — nothing predates the baseline window.
		for (let i = 0; i < 5; i++) wake(db, NOW - i * 2 * H - H, 'php-fpm', 'myapp');
		expect(newWakerRule.evaluate(ctx(db))).toEqual([]);
	});

	test('ages out naturally: yesterday-new identity with baseline presence is silent', () => {
		const db = openMemoryDb();
		setup(db);
		wake(db, NOW - 3 * D, 'php-fpm', 'myapp'); // now part of the baseline
		for (let i = 0; i < 3; i++) wake(db, NOW - i * 2 * H - H, 'php-fpm', 'myapp');
		expect(newWakerRule.evaluate(ctx(db))).toEqual([]);
	});

	test('suppressed while probe contact is stale', () => {
		const db = openMemoryDb();
		setup(db);
		for (let i = 0; i < 3; i++) wake(db, NOW - i * 2 * H - H, 'php-fpm', 'myapp');
		const stale = { db, config: { probe_last_contact: String(NOW - 3600) }, now: NOW };
		expect(newWakerRule.evaluate(stale)).toEqual([]);
	});

	test('a capture change is not a new waker: the baseline restarts after it', () => {
		const db = openMemoryDb();
		setup(db);
		recordCaptureBackend(db, 'fanotify', NOW - 14 * D);
		recordCaptureBackend(db, 'ebpf', NOW - 2 * D);
		// The same actor has a different name once container attribution changes.
		for (let i = 0; i < 3; i++) wake(db, NOW - i * 2 * H - H, 'smbd', 'smb', 'txg_writer');
		expect(newWakerRule.evaluate(ctx(db))).toEqual([]);
	});

	test('a week after a capture change, a new name is new again', () => {
		const db = openMemoryDb();
		setup(db);
		recordCaptureBackend(db, 'fanotify', NOW - 14 * D);
		recordCaptureBackend(db, 'ebpf', NOW - 8 * D);
		for (let i = 0; i < 3; i++) wake(db, NOW - i * 2 * H - H, 'php-fpm', 'myapp');
		const drafts = newWakerRule.evaluate(ctx(db));
		expect(drafts.map(d => d.key)).toEqual(['tank:myapp']);
		expect(drafts[0]?.detail).toContain('preceding 7 days');
	});

	test('a TXG sync is wake evidence without a named waker', () => {
		const db = openMemoryDb();
		setup(db);
		for (let i = 0; i < 3; i++) wake(db, NOW - i * 2 * H - H, 'ZFS txg sync', '', 'txg');
		expect(newWakerRule.evaluate(ctx(db))).toEqual([]);
	});
	test('an unavailable wake is no baseline for calling a named actor new', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: NOW - 8 * D, attributionStatus: 'unavailable' });
		for (let i = 0; i < 3; i++) wake(db, NOW - i * 2 * H - H, 'reader', '', 'disk_read');
		expect(newWakerRule.evaluate(ctx(db))).toEqual([]);
	});

	test('a writer named once writer tracing starts is not new where it was a generic flush', () => {
		const db = openMemoryDb();
		setup(db);
		for (let day = 12; day >= 1; day--) wake(db, NOW - day * D - H, 'ZFS txg sync', '', 'txg');
		for (let i = 0; i < 3; i++) wake(db, NOW - i * 2 * H - H, 'writer', '', 'txg_writer');
		expect(newWakerRule.evaluate(ctx(db))).toEqual([]);
	});

	test('generic flushes could have hidden a likely writer, as a verified one', () => {
		const db = openMemoryDb();
		setup(db);
		for (let day = 12; day >= 1; day--) wake(db, NOW - day * D - H, 'ZFS txg sync', '', 'txg');
		for (let i = 0; i < 3; i++) wake(db, NOW - i * 2 * H - H, 'writer', '', 'txg_candidate');
		expect(newWakerRule.evaluate(ctx(db))).toEqual([]);
	});

	test('turning tracing on does not make a likely writer new once verified', () => {
		const db = openMemoryDb();
		setup(db);
		for (let day = 12; day >= 1; day--) wake(db, NOW - day * D - H, 'smbd', '', 'txg_candidate');
		for (let i = 0; i < 3; i++) wake(db, NOW - i * 2 * H - H, 'smbd', '', 'txg_writer');
		expect(newWakerRule.evaluate(ctx(db))).toEqual([]);
	});

	test('a generic flush does not hide a reader, so a new reader is still new', () => {
		const db = openMemoryDb();
		setup(db);
		for (let day = 12; day >= 1; day--) wake(db, NOW - day * D - H, 'ZFS txg sync', '', 'txg');
		for (let i = 0; i < 3; i++) wake(db, NOW - i * 2 * H - H, 'reader', '', 'disk_read');
		expect(newWakerRule.evaluate(ctx(db)).map(d => d.key)).toEqual(['tank:reader']);
	});

	test('a named writer is new once writer attribution held for the whole baseline', () => {
		const db = openMemoryDb();
		setup(db);
		wake(db, NOW - 12 * D - H, 'ZFS txg sync', '', 'txg');
		for (let day = 11; day >= 1; day--) wake(db, NOW - day * D - H, 'backup', '', 'txg_writer');
		for (let i = 0; i < 3; i++) wake(db, NOW - i * 2 * H - H, 'writer', '', 'txg_writer');
		expect(newWakerRule.evaluate(ctx(db)).map(d => d.key)).toEqual(['tank:writer']);
	});

	test('a new snapshot task is a new waker, whatever capture could have hidden', () => {
		const db = openMemoryDb();
		setup(db);
		insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: NOW - 3 * D, attributionStatus: 'unavailable' });
		for (let i = 0; i < 6; i++) wake(db, NOW - i * H - H, 'ZFS snapshot', '', 'zfs');
		expect(newWakerRule.evaluate(ctx(db)).map(d => d.key)).toEqual(['tank:ZFS snapshot']);
	});
});
