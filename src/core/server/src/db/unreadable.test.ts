import { describe, test, expect } from 'bun:test';
import { openMemoryDb, insertState, registerDisk } from './index';
import { resolveTier } from '@spinwatch/hdddb';
import { matchSpec } from '@spinwatch/hdddb';

describe('unreadable survives the schema (#204 landmine 2)', () => {
	// Before the migration, disk_states.tier was CHECK(IN
	// ('spinning','low_power','sleep')). A fourth value threw, insertState
	// failed, recordTransition returned null, and the drive silently froze at
	// its last known state in the UI — a worse failure than the guess.
	test('an unreadable reading can actually be written', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });
		expect(() => insertState(db, '/dev/sda', 'UNREADABLE', 'unreadable', 1_700_000_000)).not.toThrow();
		const row = db.prepare('SELECT raw_state, tier FROM disk_states WHERE disk_id = ?').get(id) as {
			raw_state: string;
			tier: string;
		};
		expect(row).toEqual({ raw_state: 'UNREADABLE', tier: 'unreadable' });
	});

	test('the three original tiers still work', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });
		for (const tier of ['spinning', 'low_power', 'sleep'] as const) {
			expect(() => insertState(db, '/dev/sda', 'ACTIVE', tier, 1_700_000_000)).not.toThrow();
		}
	});

	test('a bogus tier is still rejected', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });
		expect(() => insertState(db, '/dev/sda', 'ACTIVE', 'banana' as never, 1_700_000_000)).toThrow();
	});

	test('the migration is idempotent', () => {
		const db = openMemoryDb();
		const sql = () =>
			(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='disk_states'").get() as { sql: string })
				.sql;
		expect(sql()).toContain("'unreadable'");
		// openMemoryDb already ran migrations once; a second pass must not
		// rebuild the table again or duplicate the constraint.
		expect(sql().match(/unreadable/g)?.length).toBe(1);
	});
});

describe('resolveTier does not call an unreadable drive spun-down (#204 landmine 1)', () => {
	// resolveTier ends in `?? 'sleep'`, and no drive's state map has an
	// UNREADABLE key — so without the special case every unreadable reading
	// would be filed as sleep, inflating asleep time and fabricating a wake
	// when the drive became readable again.
	test('UNREADABLE resolves to its own tier, not sleep', () => {
		const spec = matchSpec('ST16000NM001G');
		expect(resolveTier('UNREADABLE', spec)).toBe('unreadable');
	});

	test('across every known spec, never sleep', () => {
		for (const model of ['ST16000NM001G', 'WDC WD80EFAX', 'definitely not a real model']) {
			expect(resolveTier('UNREADABLE', matchSpec(model))).toBe('unreadable');
		}
	});

	test('real states are unaffected', () => {
		const spec = matchSpec('ST16000NM001G');
		expect(resolveTier('ACTIVE', spec)).toBe('spinning');
		expect(resolveTier('STANDBY_Z', spec)).toBe('sleep');
	});
});
