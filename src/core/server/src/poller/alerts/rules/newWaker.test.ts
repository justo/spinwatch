import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertWake } from '../../../db';
import type { AlertContext } from '../types';
import { newWakerRule } from './newWaker';

const NOW = Math.floor(Date.now() / 1000);
const H = 3600;
const D = 86_400;

function ctx(db: ReturnType<typeof openMemoryDb>): AlertContext {
	return { db, config: { probe_last_contact: String(NOW - 10) }, now: NOW };
}

function wake(db: ReturnType<typeof openMemoryDb>, at: number, process: string, container = ''): void {
	insertWake(db, {
		device: '/dev/sda',
		pool: 'tank',
		woken_at: at,
		attributions: [
			{
				process_name: process,
				container_name: container || null,
				pool: 'tank',
				read_seconds: 1,
				write_seconds: 1,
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
});
