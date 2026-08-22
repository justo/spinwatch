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
		// `apppool` is in the probe's health snapshot but has no rotational member.
		const drafts = poolHealthRule.evaluate(ctx({ pool_health: '{"tank":"ONLINE","apppool":"DEGRADED"}' }));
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

	// #209: health alone cannot say which drive to pull. When the probe supplies
	// the vdev list, the alert must name it.
	test('names the faulted drive when vdev detail is available', () => {
		const drafts = poolHealthRule.evaluate(
			ctx({
				pool_health: '{"tank":"DEGRADED"}',
				pool_status: JSON.stringify({
					tank: {
						vdevs: [
							{ device: '/dev/sda1', state: 'ONLINE' },
							{ device: '/dev/sdc1', state: 'FAULTED', note: 'too many errors' },
						],
					},
				}),
			}),
		);
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.detail).toContain('/dev/sdc1');
		expect(drafts[0]!.detail).toContain('FAULTED');
		expect(drafts[0]!.detail).toContain('too many errors');
		// The remediation advice must survive alongside the new detail.
		expect(drafts[0]!.detail).toContain('replace the failed device');
	});

	test('keeps error counters out of the context, so a worsening pool does not re-raise', () => {
		// raiseAlert compares serialized context. Counters climb every tick on a
		// pool that is actively erroring, which would re-raise the alert and emit
		// an SSE event each time with nothing new to say.
		const drafts = poolHealthRule.evaluate(
			ctx({
				pool_health: '{"tank":"DEGRADED"}',
				pool_status: JSON.stringify({
					tank: {
						vdevs: [{ device: '/dev/sdc1', state: 'FAULTED', note: 'too many errors', read: 86, write: 0, cksum: 23 }],
					},
				}),
			}),
		);
		const vdevs = (drafts[0]!.context as { vdevs: Record<string, unknown>[] }).vdevs;
		expect(Object.keys(vdevs[0]!).sort()).toEqual(['device', 'note', 'state']);
	});

	test('summarises rather than listing when several drives are bad', () => {
		const drafts = poolHealthRule.evaluate(
			ctx({
				pool_health: '{"tank":"DEGRADED"}',
				pool_status: JSON.stringify({
					tank: {
						vdevs: [
							{ device: '/dev/sda1', state: 'FAULTED' },
							{ device: '/dev/sdc1', state: 'UNAVAIL' },
							{ device: '/dev/sdf1', state: 'OFFLINE' },
						],
					},
				}),
			}),
		);
		expect(drafts[0]!.detail).toContain('3 devices');
		expect(drafts[0]!.detail).toContain('/dev/sda1');
	});

	// A probe predating #209 sends no vdev list. The alert must still fire with
	// its original wording rather than degrading to nothing.
	test('falls back to pool-level wording without vdev detail', () => {
		const drafts = poolHealthRule.evaluate(ctx({ pool_health: '{"tank":"FAULTED"}' }));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.detail).toContain('cannot serve data');
	});

	test('malformed vdev detail does not break the alert', () => {
		const drafts = poolHealthRule.evaluate(ctx({ pool_health: '{"tank":"DEGRADED"}', pool_status: 'not json' }));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.title).toBe('Pool tank is DEGRADED');
	});
});
