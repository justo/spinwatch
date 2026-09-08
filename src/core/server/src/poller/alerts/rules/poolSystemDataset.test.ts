import { describe, expect, test } from 'bun:test';
import { openMemoryDb, registerDisk } from '../../../db';
import type { AlertContext } from '../types';
import { poolSystemDatasetRule } from './poolSystemDataset';

const NOW = Math.floor(Date.now() / 1000);

function ctx(db: ReturnType<typeof openMemoryDb>, placement?: unknown): AlertContext {
	const config: Record<string, string> = { probe_last_contact: String(NOW - 10) };
	if (placement !== undefined) {
		config.pool_placement = typeof placement === 'string' ? placement : JSON.stringify(placement);
	}
	return { db, config, now: NOW };
}

function monitor(db: ReturnType<typeof openMemoryDb>, pool: string, device = `/dev/${pool}0`): void {
	registerDisk(db, { device, pool, serial: `${pool}-serial` });
}

function confirmed(pool: string, poolSet = true) {
	return {
		kind: 'system_dataset',
		pool,
		dataset: `${pool}/.system`,
		path: '/var/db/system',
		source: 'platform',
		pool_set: poolSet,
	};
}

function inferred(pool: string) {
	return { kind: 'system_dataset', pool, dataset: `${pool}/.system`, path: '/var/db/system', source: 'mount_table' };
}

describe('poolSystemDatasetRule', () => {
	test('a confirmed system dataset on a monitored pool is critical', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		const drafts = poolSystemDatasetRule.evaluate(ctx(db, [confirmed('pool2')]));

		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe('pool2');
		expect(drafts[0]!.severity).toBe('critical');
		expect(drafts[0]!.title).toBe('pool2 cannot sleep — it hosts the TrueNAS system dataset');
		expect(drafts[0]!.detail).toContain('on pool2: pool2/.system (/var/db/system)');
		expect(drafts[0]!.detail).toContain('System → Advanced → Storage');
		expect(drafts[0]!.context).toMatchObject({ pool: 'pool2', confirmed: true, pool_set: true });
	});

	// The good case, and the one the live validation run on #225 saw: the system
	// dataset on the boot pool never reaches a monitored pool, so nothing fires.
	test('a system dataset off the monitored pools says nothing', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		expect(poolSystemDatasetRule.evaluate(ctx(db, [confirmed('freenas-boot')]))).toEqual([]);
		expect(poolSystemDatasetRule.evaluate(ctx(db))).toEqual([]);
	});

	// Severity tracks provenance (#175). A probe with no credential still infers
	// this from the mount table, and that stays the warn it has always been.
	test('an inferred finding stays at warn and says it was inferred', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		const drafts = poolSystemDatasetRule.evaluate(ctx(db, [inferred('pool2')]));

		expect(drafts[0]!.severity).toBe('warn');
		expect(drafts[0]!.detail).toContain('inferred this from the host mount table');
		expect(drafts[0]!.context).toMatchObject({ confirmed: false });
	});

	test('a probe predating source reporting grades as inference', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		const drafts = poolSystemDatasetRule.evaluate(
			ctx(db, [{ kind: 'system_dataset', pool: 'pool2', dataset: 'pool2/.system', path: '/var/db/system' }]),
		);
		expect(drafts[0]!.severity).toBe('warn');
	});

	// A key arriving upgrades the same alert rather than raising a second one
	// beside the inferred finding it replaces.
	test('the key is the pool, so confirmation updates rather than duplicates', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		const before = poolSystemDatasetRule.evaluate(ctx(db, [inferred('pool2')]));
		const after = poolSystemDatasetRule.evaluate(ctx(db, [confirmed('pool2')]));
		expect(after[0]!.key).toBe(before[0]!.key);
	});

	test('a defaulted placement reads differently from a chosen one', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		const defaulted = poolSystemDatasetRule.evaluate(ctx(db, [confirmed('pool2', false)]));
		expect(defaulted[0]!.detail).toContain('TrueNAS defaulted it here');

		const chosen = poolSystemDatasetRule.evaluate(ctx(db, [confirmed('pool2', true)]));
		expect(chosen[0]!.detail).toContain('This pool was chosen for it');
	});

	test('a fact without a mountpoint keeps the finding and drops the parenthetical', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		const drafts = poolSystemDatasetRule.evaluate(
			ctx(db, [{ kind: 'system_dataset', pool: 'pool2', dataset: 'pool2/.system', source: 'platform' }]),
		);
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.detail).not.toContain('undefined');
	});

	test('malformed pool_placement is ignored, not thrown on', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		expect(poolSystemDatasetRule.evaluate(ctx(db, 'not json'))).toEqual([]);
		expect(poolSystemDatasetRule.evaluate(ctx(db, [{ kind: 'system_dataset', pool: 'pool2' }, null, 7]))).toEqual([]);
		expect(poolSystemDatasetRule.evaluate(ctx(db, [{ ...confirmed('pool2'), pool_set: 'yes' }]))).toEqual([]);
	});

	test('suppressed while probe contact is stale', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		const stale: AlertContext = {
			db,
			config: { probe_last_contact: String(NOW - 3600), pool_placement: JSON.stringify([confirmed('pool2')]) },
			now: NOW,
		};
		expect(poolSystemDatasetRule.evaluate(stale)).toEqual([]);
	});
});
