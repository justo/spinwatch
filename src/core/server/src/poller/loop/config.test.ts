import { describe, expect, test } from 'bun:test';
import { openMemoryDb } from '../../db';
import { upsertConfig } from '../../db/queries/config';
import { readConfig } from './config';
import { readContinuousConfig } from '../sampler';

describe('stored timer intervals', () => {
	for (const seconds of ['86400', '999999999']) {
		test(`bounds previously saved intervals of ${seconds} seconds`, () => {
			const db = openMemoryDb();
			try {
				upsertConfig(db, {
					poll_interval_seconds: seconds,
					ping_interval_seconds: seconds,
					continuous_sample_interval_seconds: seconds,
				});
				expect(readConfig(db).pollIntervalSeconds).toBe(86_400);
				expect(readConfig(db).pingIntervalSeconds).toBe(86_400);
				expect(readContinuousConfig(db).sampleIntervalSeconds).toBe(86_400);
			} finally {
				db.close();
			}
		});
	}
});
