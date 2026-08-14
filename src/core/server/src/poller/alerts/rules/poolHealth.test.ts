import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk } from '../../../db';
import type { AlertContext } from '../types';
import { poolHealthRule } from './poolHealth';

const NOW = 1_700_000_000;

// A db with `tank` and `pool2` as monitored (rotational) pools.
function monitoredDb(): ReturnType<typeof openMemoryDb> {
	const db = openMemoryDb();
	registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
	registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'S-B' });
	return db;
}

function ctx(config: Record<string, string>, db = monitoredDb()): AlertContext {
	return { db, config: { probe_last_contact: String(NOW - 10), ...config }, now: NOW };
}

describe('poolHealthRule', () => {
	test('silent before the loop has stamped pool health', () => {
		expect(poolHealthRule.evaluate(ctx({}))).toEqual([]);
	});

	test('silent while every pool is ONLINE', () => {
		expect(poolHealthRule.evaluate(ctx({ pool_health: '{"tank":"ONLINE","pool2":"ONLINE"}' }))).toEqual([]);
	});

	test('raises critical per non-ONLINE pool with state-specific advice', () => {
		const drafts = poolHealthRule.evaluate(ctx({ pool_health: '{"tank":"DEGRADED","pool2":"ONLINE"}' }));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe('tank');
		expect(drafts[0]!.severity).toBe('critical');
		expect(drafts[0]!.title).toBe('Pool tank is DEGRADED');
		expect(drafts[0]!.detail).toContain('replace the failed device');
	});

	test('unknown states still raise, with generic advice', () => {
		const drafts = poolHealthRule.evaluate(ctx({ pool_health: '{"tank":"SPLIT"}' }));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.detail).toContain('SPLIT');
	});

	test('ignores non-monitored (SSD) pools even when they report DEGRADED', () => {
		// `orpheus` is in the probe's health snapshot but has no rotational member.
		const drafts = poolHealthRule.evaluate(ctx({ pool_health: '{"tank":"ONLINE","orpheus":"DEGRADED"}' }));
		expect(drafts).toEqual([]);
	});

	test('suppressed while probe contact is stale', () => {
		const stale = {
			db: monitoredDb(),
			config: { pool_health: '{"tank":"FAULTED"}', probe_last_contact: String(NOW - 3600) },
			now: NOW,
		};
		expect(poolHealthRule.evaluate(stale)).toEqual([]);
	});

	test('silent on malformed config rather than throwing', () => {
		expect(poolHealthRule.evaluate(ctx({ pool_health: 'not json' }))).toEqual([]);
	});
});
