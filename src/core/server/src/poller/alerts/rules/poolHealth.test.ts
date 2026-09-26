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
		// `pool3` is in the probe's health snapshot but has no rotational member.
		const drafts = poolHealthRule.evaluate(ctx({ pool_health: '{"tank":"ONLINE","pool3":"DEGRADED"}' }));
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

	// #288: a note zpool already parenthesised must not be wrapped again.
	test('does not double-parenthesise an annotation zpool already bracketed', () => {
		const drafts = poolHealthRule.evaluate(
			ctx({
				pool_health: '{"tank":"DEGRADED"}',
				pool_status: JSON.stringify({
					tank: { vdevs: [{ device: '/dev/sdc1', state: 'OFFLINE', note: '(resilvering)' }] },
				}),
			}),
		);
		expect(drafts[0]!.detail).toContain('/dev/sdc1 is OFFLINE (resilvering).');
		expect(drafts[0]!.detail).not.toContain('((');
	});

	test('says nothing about a vdev with no note', () => {
		const drafts = poolHealthRule.evaluate(
			ctx({
				pool_health: '{"tank":"DEGRADED"}',
				pool_status: JSON.stringify({ tank: { vdevs: [{ device: '/dev/sdc1', state: 'OFFLINE', note: '' }] } }),
			}),
		);
		expect(drafts[0]!.detail).toContain('/dev/sdc1 is OFFLINE.');
	});

	// #310: the probe now sends spares and a class per leaf. The vdev lists
	// below mirror what it parses from the rig's captures.
	describe('vdev classes', () => {
		const status = (health: string, vdevs: object[]) => ({
			pool_health: JSON.stringify({ tank: health }),
			pool_status: JSON.stringify({ tank: { vdevs } }),
		});

		test('an idle AVAIL spare is not a bad device', () => {
			const drafts = poolHealthRule.evaluate(
				ctx(
					status('DEGRADED', [
						{ device: '/dev/sdb1', state: 'OFFLINE', class: 'data' },
						{ device: '/dev/sdf1', state: 'AVAIL', class: 'spare' },
					]),
				),
			);
			expect(drafts[0]!.detail).toContain('/dev/sdb1 is OFFLINE.');
			expect(drafts[0]!.detail).not.toContain('/dev/sdf1');
		});

		test('an ONLINE pool with an AVAIL spare raises nothing', () => {
			expect(
				poolHealthRule.evaluate(ctx(status('ONLINE', [{ device: '/dev/sdf1', state: 'AVAIL', class: 'spare' }]))),
			).toEqual([]);
		});

		test('names the role of a failed non-data device', () => {
			const drafts = poolHealthRule.evaluate(
				ctx(status('DEGRADED', [{ device: '/dev/sde1', state: 'FAULTED', class: 'log', note: 'too many errors' }])),
			);
			expect(drafts[0]!.detail).toContain('Log device /dev/sde1 is FAULTED (too many errors).');
			expect((drafts[0]!.context as { vdevs: Record<string, unknown>[] }).vdevs[0]!.class).toBe('log');
		});

		test('a DEGRADED pool says its hot spare has taken over, once', () => {
			const drafts = poolHealthRule.evaluate(
				ctx(
					status('DEGRADED', [
						{ device: '/dev/sdb1', state: 'OFFLINE', class: 'data' },
						{ device: '/dev/sdf1', state: 'ONLINE', class: 'data' },
						{ device: '/dev/sdf1', state: 'INUSE', class: 'spare', note: 'currently in use' },
					]),
				),
			);
			expect(drafts).toHaveLength(1);
			expect(drafts[0]!.severity).toBe('critical');
			expect(drafts[0]!.detail).toContain('/dev/sdb1 is OFFLINE. Hot spare /dev/sdf1 is in use.');
			expect(drafts[0]!.context).toMatchObject({ spares_in_use: ['/dev/sdf1'] });
		});

		// The member came back and ZFS left the spare attached: the pool reads
		// ONLINE and, before #310, nothing said the spare was spent.
		test('an ONLINE pool still on its spare warns', () => {
			const drafts = poolHealthRule.evaluate(
				ctx(
					status('ONLINE', [
						{ device: '/dev/sdb1', state: 'ONLINE', class: 'data' },
						{ device: '/dev/sdf1', state: 'ONLINE', class: 'data' },
						{ device: '/dev/sdf1', state: 'INUSE', class: 'spare', note: 'currently in use' },
					]),
				),
			);
			expect(drafts).toHaveLength(1);
			expect(drafts[0]!.severity).toBe('warn');
			expect(drafts[0]!.title).toBe('Pool tank is running on a hot spare');
			expect(drafts[0]!.detail).toContain('zpool detach');
		});
	});

	// #289: the alert advised replacing a device for the whole six hours the
	// replacement was resilvering, on a dashboard drawing that resilver.
	describe('with a replacement already in flight', () => {
		function resilveringDb(kind = 'resilver', pool = 'tank') {
			const db = monitoredDb();
			db.prepare(
				'INSERT INTO maintenance_spans (pool, kind, started_at, ended_at, last_seen_at) VALUES (?, ?, ?, NULL, ?)',
			).run(pool, kind, NOW - 1500, NOW - 30);
			return db;
		}

		test('points at the running resilver instead of at a remedy in flight', () => {
			const drafts = poolHealthRule.evaluate(ctx({ pool_health: '{"tank":"DEGRADED"}' }, resilveringDb()));
			expect(drafts).toHaveLength(1);
			expect(drafts[0]!.severity).toBe('critical');
			expect(drafts[0]!.detail).toContain('resilver has been running on this pool since');
			expect(drafts[0]!.detail).not.toContain('replace the failed device');
			expect(drafts[0]!.context).toMatchObject({ resilver_started_at: NOW - 1500 });
		});

		test('a sequential resilver counts too', () => {
			const drafts = poolHealthRule.evaluate(ctx({ pool_health: '{"tank":"DEGRADED"}' }, resilveringDb('rebuild')));
			expect(drafts[0]!.detail).toContain('rebuild has been running');
		});

		test('still names the drive being rebuilt', () => {
			const drafts = poolHealthRule.evaluate(
				ctx(
					{
						pool_health: '{"tank":"DEGRADED"}',
						pool_status: JSON.stringify({
							tank: { vdevs: [{ device: '/dev/sdc1', state: 'OFFLINE', note: '(resilvering)' }] },
						}),
					},
					resilveringDb(),
				),
			);
			expect(drafts[0]!.detail).toContain('/dev/sdc1');
			expect(drafts[0]!.detail).toContain('resilver has been running');
		});

		test('detail is stable across ticks, so the alert does not churn', () => {
			const db = resilveringDb();
			const first = poolHealthRule.evaluate({
				db,
				config: { probe_last_contact: String(NOW - 10), pool_health: '{"tank":"DEGRADED"}' },
				now: NOW,
			});
			const later = poolHealthRule.evaluate({
				db,
				config: { probe_last_contact: String(NOW + 3590), pool_health: '{"tank":"DEGRADED"}' },
				now: NOW + 3600,
			});
			expect(later[0]!.detail).toBe(first[0]!.detail);
		});

		// A scrub is not a replacement; the remedy still stands.
		test('a running scrub does not soften the advice', () => {
			const drafts = poolHealthRule.evaluate(ctx({ pool_health: '{"tank":"DEGRADED"}' }, resilveringDb('scrub')));
			expect(drafts[0]!.detail).toContain('replace the failed device');
		});

		test('a closed resilver span does not soften the advice', () => {
			const db = monitoredDb();
			db.prepare(
				'INSERT INTO maintenance_spans (pool, kind, started_at, ended_at, last_seen_at) VALUES (?, ?, ?, ?, ?)',
			).run('tank', 'resilver', NOW - 9000, NOW - 600, NOW - 600);
			expect(poolHealthRule.evaluate(ctx({ pool_health: '{"tank":"DEGRADED"}' }, db))[0]!.detail).toContain(
				'replace the failed device',
			);
		});

		test("a resilver on another pool is not this pool's", () => {
			const drafts = poolHealthRule.evaluate(
				ctx({ pool_health: '{"tank":"DEGRADED"}' }, resilveringDb('resilver', 'pool2')),
			);
			expect(drafts[0]!.detail).toContain('replace the failed device');
		});

		// FAULTED/UNAVAIL advice is diagnosis, not a remedy to contradict.
		test('leaves non-DEGRADED advice alone', () => {
			const drafts = poolHealthRule.evaluate(ctx({ pool_health: '{"tank":"FAULTED"}' }, resilveringDb()));
			expect(drafts[0]!.detail).toContain('cannot serve data');
		});
	});
});
