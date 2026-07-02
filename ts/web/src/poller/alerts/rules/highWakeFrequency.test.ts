import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertWake } from '../../../db';
import { upsertConfig } from '../../../db/queries/config';
import { getConfig } from '../../../db';
import { highWakeFrequencyRule } from './highWakeFrequency';
import type { AlertContext } from '../types';

const NOW = 1_700_000_000;

function ctx(db: ReturnType<typeof openMemoryDb>): AlertContext {
	return { db, config: getConfig(db), now: NOW };
}

// Register one disk on a pool and record `count` wakes for it, `stepSeconds`
// apart ending just before NOW.
function seedWakes(db: ReturnType<typeof openMemoryDb>, device: string, pool: string, count: number, stepSeconds = 10) {
	registerDisk(db, { device, pool, serial: device, model: 'TestDrive' });
	for (let i = 0; i < count; i++) {
		insertWake(db, { pool, device, woken_at: NOW - (i + 1) * stepSeconds });
	}
}

describe('highWakeFrequencyRule', () => {
	test('raises a draft for a drive over the threshold in the window', () => {
		const db = openMemoryDb();
		upsertConfig(db, { alert_wake_freq_threshold: '3' });
		seedWakes(db, '/dev/sda', 'tank', 4);

		const drafts = highWakeFrequencyRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.severity).toBe('warn');
		expect(drafts[0]!.title).toContain('High wake frequency');
		expect(drafts[0]!.detail).toContain('4 wakes');
	});

	test('stays silent below the threshold', () => {
		const db = openMemoryDb();
		upsertConfig(db, { alert_wake_freq_threshold: '5' });
		seedWakes(db, '/dev/sda', 'tank', 3);

		expect(highWakeFrequencyRule.evaluate(ctx(db))).toHaveLength(0);
	});

	test('ignores wakes outside the window', () => {
		const db = openMemoryDb();
		upsertConfig(db, { alert_wake_freq_threshold: '2', alert_wake_freq_window_seconds: '100' });
		// Wakes 1000s in the past fall outside the 100s window.
		seedWakes(db, '/dev/sda', 'tank', 4, 1000);

		expect(highWakeFrequencyRule.evaluate(ctx(db))).toHaveLength(0);
	});

	test('reports each noisy drive independently', () => {
		const db = openMemoryDb();
		upsertConfig(db, { alert_wake_freq_threshold: '3' });
		seedWakes(db, '/dev/sda', 'tank', 4);
		seedWakes(db, '/dev/sdb', 'tank', 5);

		const keys = highWakeFrequencyRule.evaluate(ctx(db)).map(d => d.key);
		expect(keys).toHaveLength(2);
		expect(new Set(keys).size).toBe(2);
	});

	test('self-gates when disabled', () => {
		const db = openMemoryDb();
		upsertConfig(db, { alert_wake_freq_threshold: '3', alert_wake_freq_enabled: 'false' });
		seedWakes(db, '/dev/sda', 'tank', 10);

		expect(highWakeFrequencyRule.evaluate(ctx(db))).toHaveLength(0);
	});
});
