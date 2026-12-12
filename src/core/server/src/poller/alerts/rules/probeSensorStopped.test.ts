import { expect, test } from 'bun:test';
import { openMemoryDb } from '../../../db';
import { probeSensorStoppedRule } from './probeSensorStopped';

test('declares a warning only for a stopped sensor in a current report', () => {
	const db = openMemoryDb();
	const now = 1_700_000_000;
	const failure = { name: 'diskstats', failures: 2, last_error: 'example read failed', last_error_at: now - 10 };
	const ctx = {
		db,
		now,
		config: {
			probe_last_contact: String(now - 10),
			probe_sensor_failures: JSON.stringify([
				{ ...failure, running: false },
				{ ...failure, name: 'txg', running: true },
			]),
		},
	};

	expect(probeSensorStoppedRule.evaluate(ctx)).toEqual([
		expect.objectContaining({ key: 'diskstats', severity: 'warn', context: { sensor: 'diskstats' } }),
	]);
	expect(probeSensorStoppedRule.evaluate({ ...ctx, now: now + 180 })).toEqual([]);
	expect(probeSensorStoppedRule.evaluate({ ...ctx, config: { ...ctx.config, probe_sensor_failures: 'null' } })).toEqual(
		[],
	);
	db.close();
});
