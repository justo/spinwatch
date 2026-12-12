import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk } from '../../../db';
import type { AlertContext } from '../types';
import { poolAppDataRule } from './poolAppData';

const NOW = Math.floor(Date.now() / 1000);
const H = 3600;

function ctx(db: ReturnType<typeof openMemoryDb>, placement?: unknown): AlertContext {
	const config: Record<string, string> = { probe_last_contact: String(NOW - 10) };
	if (placement !== undefined) {
		config.pool_placement = typeof placement === 'string' ? placement : JSON.stringify(placement);
	}
	return { db, config, now: NOW };
}

function fact(kind: string, pool: string, dataset: string, path: string) {
	return { kind, pool, dataset, path };
}

// Make `pool` monitored by giving it a rotational member.
function monitor(db: ReturnType<typeof openMemoryDb>, pool: string, device = `/dev/${pool}0`): void {
	registerDisk(db, { device, pool, serial: `${pool}-serial` });
}

// An eBPF activity session active in every second it spans.
function session(
	db: ReturnType<typeof openMemoryDb>,
	o: { pool: string; process: string; container?: string; from: number; to: number },
): void {
	db.prepare(`
    INSERT INTO io_sessions (process_name, container_id, container_name, pool, started_at, ended_at, open,
                             capture_kind, active_seconds)
    VALUES (?, ?, ?, ?, ?, ?, 0, 'ebpf_activity', ?)
  `).run(o.process, o.container ? 'cid' : '', o.container ?? '', o.pool, o.from, o.to, o.to - o.from + 1);
}

describe('poolAppDataRule', () => {
	test('raises when one container holds near-continuous IO across the window', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		session(db, { pool: 'tank', process: 'node', container: 'myapp', from: NOW - 13 * H, to: NOW - 1000 });

		const drafts = poolAppDataRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe('tank:myapp');
		expect(drafts[0]!.title).toBe('myapp is keeping tank awake');
		expect(drafts[0]!.severity).toBe('warn');
	});

	test('ignores a non-monitored (SSD) pool even under continuous IO', () => {
		const db = openMemoryDb();
		// `pool3` is an all-flash pool: sampled by io_sessions, but no rotational
		// member, so not monitored — this is the bug the gating fixes.
		session(db, { pool: 'pool3', process: 'dockerd', from: NOW - 13 * H, to: NOW });
		expect(poolAppDataRule.evaluate(ctx(db))).toEqual([]);
	});

	test('adds an identity’s split sessions together', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		session(db, { pool: 'tank', process: 'node', container: 'myapp', from: NOW - 12 * H, to: NOW - 6 * H });
		session(db, { pool: 'tank', process: 'node', container: 'myapp', from: NOW - 6 * H + 1, to: NOW - H });
		expect(poolAppDataRule.evaluate(ctx(db))).toHaveLength(1);
	});

	test('intermittent IO stays silent', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		session(db, { pool: 'tank', process: 'node', container: 'myapp', from: NOW - 4 * H, to: NOW - 2 * H });
		expect(poolAppDataRule.evaluate(ctx(db))).toEqual([]);
	});

	test('no io_sessions (sampler off) → silent', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		expect(poolAppDataRule.evaluate(ctx(db))).toEqual([]);
	});

	test('falls back to the process name outside containers', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		session(db, { pool: 'tank', process: 'rsync', from: NOW - 13 * H, to: NOW });
		const drafts = poolAppDataRule.evaluate(ctx(db));
		expect(drafts[0]!.key).toBe('tank:rsync');
	});

	test('suppressed while probe contact is stale', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		session(db, { pool: 'tank', process: 'node', container: 'myapp', from: NOW - 13 * H, to: NOW });
		const stale = { db, config: { probe_last_contact: String(NOW - 3600) }, now: NOW };
		expect(poolAppDataRule.evaluate(stale)).toEqual([]);
	});
});

// The configuration half (#130 part B): placement facts the probe reports on
// /info, stamped into `pool_placement` by the poll loop.
describe('poolAppDataRule — placement facts', () => {
	test('raises a standing advisory with no IO at all', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		const drafts = poolAppDataRule.evaluate(
			ctx(db, [fact('docker_root', 'pool2', 'pool2/ix-apps/docker', '/mnt/.ix-apps/docker')]),
		);
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe('placement:docker_root:pool2/ix-apps/docker');
		expect(drafts[0]!.severity).toBe('warn');
		expect(drafts[0]!.title).toBe("pool2 hosts Docker's data-root");
		expect(drafts[0]!.detail).toContain('/mnt/.ix-apps/docker');
		expect(drafts[0]!.detail).toContain("moving Docker's data-root to an SSD pool");
		expect(drafts[0]!.context).toMatchObject({ pool: 'pool2', kind: 'docker_root' });
	});

	// The system dataset is pool_system_dataset's finding since #225, and a pool
	// hosting it is out of this rule's scope entirely — the advice here is all
	// downstream of a pool that cannot sleep at all.
	test('leaves the system dataset — and the pool hosting it — to its own rule', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		monitor(db, 'tank', '/dev/tank0');
		const drafts = poolAppDataRule.evaluate(
			ctx(db, [
				fact('app_data', 'tank', 'tank/ix-apps', '/mnt/.ix-apps'),
				fact('app_data', 'pool2', 'pool2/ix-apps', '/mnt/pool2/ix-apps'),
				fact('system_dataset', 'pool2', 'pool2/.system', '/var/db/system'),
			]),
		);
		expect(drafts.map(d => d.context!.pool)).toEqual(['tank']);
		expect(drafts[0]!.severity).toBe('info');
	});

	test('a busy container on a system-dataset pool raises nothing here', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		session(db, { pool: 'pool2', process: 'node', container: 'myapp', from: NOW - 13 * H, to: NOW });

		expect(
			poolAppDataRule.evaluate(ctx(db, [fact('system_dataset', 'pool2', 'pool2/.system', '/var/db/system')])),
		).toEqual([]);
	});

	test('a docker_root inside the apps dataset collapses to one finding', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		const drafts = poolAppDataRule.evaluate(
			ctx(db, [
				fact('app_data', 'pool2', 'pool2/ix-apps', '/mnt/.ix-apps'),
				fact('docker_root', 'pool2', 'pool2/ix-apps/docker', '/mnt/.ix-apps/docker'),
			]),
		);
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.context!.kind).toBe('docker_root');
	});

	test('upgrades an observed alert with the cause instead of raising a second one', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		session(db, { pool: 'pool2', process: 'dockerd', container: 'myapp', from: NOW - 13 * H, to: NOW });

		const drafts = poolAppDataRule.evaluate(
			ctx(db, [fact('docker_root', 'pool2', 'pool2/ix-apps/docker', '/mnt/.ix-apps/docker')]),
		);
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe('pool2:myapp');
		expect(drafts[0]!.detail).toContain('pool2/ix-apps/docker');
		expect(drafts[0]!.detail).toContain("moving Docker's data-root to an SSD pool");
		expect(drafts[0]!.context!.placement).toHaveLength(1);
	});

	test('an observed alert on a pool with no facts keeps the generic remedy', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		monitor(db, 'pool2', '/dev/pool2a');
		session(db, { pool: 'tank', process: 'node', container: 'myapp', from: NOW - 13 * H, to: NOW });

		const drafts = poolAppDataRule.evaluate(
			ctx(db, [fact('system_dataset', 'pool2', 'pool2/.system', '/var/db/system')]),
		);
		const observed = drafts.find(d => d.key === 'tank:myapp')!;
		expect(observed.detail).toContain('Consider moving it to an SSD pool');
		expect(observed.context!.placement).toBeUndefined();
	});

	test('ignores facts about a non-monitored (SSD) pool', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		expect(
			poolAppDataRule.evaluate(ctx(db, [fact('docker_root', 'ssdpool', 'ssdpool/docker', '/mnt/ssdpool/docker')])),
		).toEqual([]);
	});

	test('an unrecognised kind degrades to generic wording rather than vanishing', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		const drafts = poolAppDataRule.evaluate(ctx(db, [fact('vm_zvol', 'pool2', 'pool2/vms', '/mnt/pool2/vms')]));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.severity).toBe('info');
		expect(drafts[0]!.title).toBe('pool2 hosts continuously-written data');
	});

	test('a fact without a mountpoint keeps the finding and drops the parenthetical', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		const drafts = poolAppDataRule.evaluate(ctx(db, [{ kind: 'app_data', pool: 'pool2', dataset: 'pool2/ix-apps' }]));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.detail).not.toContain('undefined');
		expect(drafts[0]!.detail).toStartWith('pool2/ix-apps is on pool2');
	});

	test('a fact with a blank dataset is dropped rather than rendered empty', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		expect(poolAppDataRule.evaluate(ctx(db, [fact('app_data', 'pool2', '', '/mnt/.ix-apps')]))).toEqual([]);
	});

	test('a non-string mountpoint is dropped rather than rendered', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		expect(
			poolAppDataRule.evaluate(ctx(db, [{ kind: 'app_data', pool: 'pool2', dataset: 'pool2/ix-apps', path: 7 }])),
		).toEqual([]);
	});

	test("an observed alert names every move, not just the first fact's", () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		session(db, { pool: 'pool2', process: 'dockerd', container: 'myapp', from: NOW - 13 * H, to: NOW });

		const drafts = poolAppDataRule.evaluate(
			ctx(db, [
				fact('app_data', 'pool2', 'pool2/ix-apps', '/mnt/.ix-apps'),
				fact('docker_root', 'pool2', 'pool2/docker', '/mnt/pool2/docker'),
			]),
		);
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.detail).toContain('moving the apps dataset to an SSD pool');
		expect(drafts[0]!.detail).toContain("moving Docker's data-root to an SSD pool");
	});

	test('malformed pool_placement is ignored, not thrown on', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		expect(poolAppDataRule.evaluate(ctx(db, 'not json'))).toEqual([]);
		expect(poolAppDataRule.evaluate(ctx(db, { nope: true }))).toEqual([]);
		expect(poolAppDataRule.evaluate(ctx(db, [{ kind: 'docker_root' }, null, 7]))).toEqual([]);
	});

	// Keys are per-dataset, so two findings of the same kind on one pool stay
	// distinct. The probe no longer emits that shape — only one dataset can hold
	// each canonical mountpoint — but the rule must not collapse them if it did.
	test('two findings of one kind on a pool keep distinct keys', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		const drafts = poolAppDataRule.evaluate(
			ctx(db, [
				fact('app_data', 'pool2', 'pool2/ix-apps', '/mnt/.ix-apps'),
				fact('app_data', 'pool2', 'pool2/apps2', '/mnt/pool2/apps2'),
			]),
		);
		expect(new Set(drafts.map(d => d.key)).size).toBe(2);
	});

	test('suppressed while probe contact is stale', () => {
		const db = openMemoryDb();
		monitor(db, 'pool2');
		const stale: AlertContext = {
			db,
			config: {
				probe_last_contact: String(NOW - 3600),
				pool_placement: JSON.stringify([fact('docker_root', 'pool2', 'pool2/ix-apps/docker', '/mnt/.ix-apps/docker')]),
			},
			now: NOW,
		};
		expect(poolAppDataRule.evaluate(stale)).toEqual([]);
	});
});

describe('poolAppDataRule — stored file-event sessions', () => {
	test('a file-event session from before eBPF raises nothing', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		db.prepare(`
      INSERT INTO io_sessions (process_name, container_id, container_name, pool, started_at, ended_at, open)
      VALUES ('rsync', '', '', 'tank', ?, ?, 0)
    `).run(NOW - 13 * H, NOW);
		expect(poolAppDataRule.evaluate(ctx(db))).toEqual([]);
	});
});
