import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SystemChanges } from '@spinwatch/shared';
import { insertState, openDb, openMemoryDb, registerDisk } from '../db';
import { upsertConfig } from '../db/queries/config';
import { insertPlatterIo } from '../db/queries/platterIo';
import { setPoolMonitored } from '../db/queries/poolMonitoring';
import { writeRemedyStatus } from '../db/queries/remedyStatus';
import { buildSleepInspection } from '../inspection';
import { apiRoutes } from '../routes/api';
import { EventStream } from '../stream';
import { gatherEvidence, hostPools, remedyInputs, TRUENAS_VERSION_KEY } from './context';

type Db = ReturnType<typeof openMemoryDb>;
const NOW = Math.floor(Date.now() / 60_000) * 60;

function recording(db: Db, contactAt = NOW) {
	db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - 2 * 86_400, NOW + 60);
	db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(NOW - 2 * 86_400, NOW + 60);
	upsertConfig(db, { probe_last_contact: String(contactAt) });
}

function drive(db: Db, device: string, pool: string, standby = '30'): number {
	const id = registerDisk(db, { device, pool, serial: `SERIAL-${device}`, hdd_standby: standby });
	db.prepare('UPDATE disks SET hdd_standby_changed_at = NULL WHERE id = ?').run(id);
	insertState(db, device, 'ACTIVE', 'spinning', NOW - 2 * 86_400);
	return id;
}

// 90 measured minutes, I/O only in the first: spinning and quiet for 89 minutes.
function quiet(db: Db, diskId: number, ioEvery = 0) {
	insertPlatterIo(
		db,
		Array.from({ length: 90 }, (_, i) => {
			const t = NOW - (90 - i) * 60;
			const io = i === 0 || (ioEvery > 0 && i % ioEvery === 0) ? 5 : 0;
			return {
				bucket_start: t,
				disk_id: diskId,
				reset: false,
				reads: io,
				writes: 0,
				sectors_read: io * 8,
				sectors_written: 0,
				io_ticks: 0,
				sampled_from: t,
				sampled_to: t + 60,
			};
		}),
	);
}

function poolStatus(db: Db, pools: string[]) {
	upsertConfig(db, {
		pool_status: JSON.stringify(
			Object.fromEntries(pools.map(p => [p, { health: 'ONLINE', status_text: '', errors_text: '', vdevs: [] }])),
		),
	});
}

describe('gatherEvidence', () => {
	test('a drive the Sleep inspection flags is timer-reset evidence with the same verdict', () => {
		const db = openMemoryDb();
		recording(db);
		const flagged = drive(db, '/dev/sda', 'tank');
		const busy = drive(db, '/dev/sdb', 'tank');
		quiet(db, flagged);
		quiet(db, busy, 10);

		const ev = gatherEvidence(db, NOW, 30);
		const byDisk = new Map(ev.map(e => [e.diskId, e]));
		expect(byDisk.get(flagged)).toMatchObject({ kind: 'timer_reset', outcome: 'raises', pool: 'tank' });
		expect(byDisk.get(flagged)!.qualifyingSeconds).toBeGreaterThan(41.5 * 60);
		expect(byDisk.get(flagged)!.summary).toMatch(/^Spinning with no I\/O for 1h 29m \(30 min timer\)$/);
		// Unmeasured hours before the 90 minutes leave it unresolved, which is no offer either.
		expect(byDisk.get(busy)).toMatchObject({ outcome: 'unresolved', qualifyingSeconds: null, summary: '' });

		const page = buildSleepInspection(db, new Map(), NOW, { pollIntervalSeconds: 30 });
		const verdicts = new Map(
			page.pools.flatMap(p => p.disks.map(d => [d.disk_id, d.checks.find(c => c.id === 'timer_reset')!.verdict])),
		);
		expect(verdicts.get(flagged)).toBe('flag');
		expect(verdicts.get(busy)).toBe('unknown');
	});

	test('the Sleep inspection stops suggesting the fix once it is in place, and keeps the flag', () => {
		const db = openMemoryDb();
		recording(db);
		quiet(db, drive(db, '/dev/sda', 'tank'));
		const row = () =>
			buildSleepInspection(db, new Map(), NOW, { pollIntervalSeconds: 30 }).pools[0]!.disks[0]!.checks.find(
				c => c.id === 'timer_reset',
			)!;
		const stamp = (state: 'applied_by_spinwatch' | 'lapsed', in_effect: boolean) =>
			writeRemedyStatus(
				db,
				'truenas-spindown',
				{ state, summary: '', facts: [], in_effect, confirmed: true },
				{ inEffectAt: null, completeAt: null, loadedSeenAt: null },
				NOW,
			);
		expect(row().remedy?.link).toBe('System Patches');
		stamp('applied_by_spinwatch', true);
		expect(row()).toMatchObject({ verdict: 'flag' });
		expect(row().remedy).toBeUndefined();
		stamp('lapsed', false);
		expect(row().remedy?.link).toBe('System Patches');
	});

	test('a stretch measured before the probe stopped recording still counts', () => {
		const db = openMemoryDb();
		recording(db, NOW - 3600);
		const id = drive(db, '/dev/sda', 'tank');
		quiet(db, id);
		const [e] = gatherEvidence(db, NOW, 30);
		expect(e).toMatchObject({ outcome: 'not_recording' });
		expect(e!.qualifyingSeconds).toBeGreaterThan(0);
		expect(e!.summary).toMatch(/^Spinning with no I\/O for /);
	});

	test('a drive in a pool switched off in Settings is not evidence', () => {
		const db = openMemoryDb();
		recording(db);
		const id = drive(db, '/dev/sda', 'tank');
		quiet(db, id);
		setPoolMonitored(db, 'tank', false, NOW);
		expect(gatherEvidence(db, NOW, 30)).toEqual([]);
	});
});

describe('hostPools', () => {
	test('Always On pools first (positive evidence), then pools with no spinning drive seen; never the boot pool', () => {
		const db = openMemoryDb();
		poolStatus(db, ['boot-pool', 'fast', 'tank', 'pool2', 'mixed']);
		drive(db, '/dev/sda', 'tank');
		drive(db, '/dev/sdb', 'pool2', 'ALWAYS ON');
		drive(db, '/dev/sdc', 'pool2', 'ALWAYS ON');
		drive(db, '/dev/sdd', 'mixed', 'ALWAYS ON');
		drive(db, '/dev/sde', 'mixed', '30');
		expect(hostPools(db, NOW)).toEqual([
			{ pool: 'pool2', kind: 'always_on' },
			{ pool: 'fast', kind: 'ssd' },
		]);
	});

	test('rotational boot pools are not hosts even when all drives are Always On', () => {
		const db = openMemoryDb();
		poolStatus(db, ['boot-pool', 'freenas-boot', 'tank']);
		drive(db, '/dev/sda', 'boot-pool', 'ALWAYS ON');
		drive(db, '/dev/sdb', 'freenas-boot', 'ALWAYS ON');
		drive(db, '/dev/sdc', 'tank', 'ALWAYS ON');
		expect(hostPools(db, NOW)).toEqual([{ pool: 'tank', kind: 'always_on' }]);
	});

	test('an HDD pool switched off in Settings is not offered: SpinWatch cannot say it stays awake', () => {
		const db = openMemoryDb();
		poolStatus(db, ['pool2']);
		drive(db, '/dev/sdb', 'pool2', 'ALWAYS ON');
		setPoolMonitored(db, 'pool2', false, NOW);
		expect(hostPools(db, NOW)).toEqual([]);
	});

	test('a pool that is not ONLINE or DEGRADED is never a host', () => {
		const db = openMemoryDb();
		upsertConfig(db, {
			pool_status: JSON.stringify({
				fast: { health: 'UNAVAIL' },
				pool2: { health: 'FAULTED' },
				pool3: { health: 'DEGRADED' },
				pool4: { health: '' },
			}),
		});
		drive(db, '/dev/sdb', 'pool2', 'ALWAYS ON');
		expect(hostPools(db, NOW)).toEqual([{ pool: 'pool3', kind: 'ssd' }]);
	});

	test('an Always On pool is not a host when a member spins down on its own or was read asleep', () => {
		const cases: [string, (db: Db, id: number) => void][] = [
			[
				'enabled EPC Standby Z',
				(db, id) =>
					db
						.prepare('UPDATE disks SET epc = ? WHERE id = ?')
						.run(JSON.stringify({ supported: true, standby_z: { enabled: true, ms: 1_800_000 } }), id),
			],
			['APM 127', (db, id) => db.prepare('UPDATE disks SET adv_power_mgmt = ? WHERE id = ?').run('127', id)],
			['a sleep reading this week', db => insertState(db, '/dev/sdc', 'STANDBY', 'sleep', NOW - 3 * 86_400)],
		];
		for (const [name, apply] of cases) {
			const db = openMemoryDb();
			poolStatus(db, ['pool2']);
			drive(db, '/dev/sdb', 'pool2', 'ALWAYS ON');
			const id = drive(db, '/dev/sdc', 'pool2', 'ALWAYS ON');
			apply(db, id);
			expect([name, hostPools(db, NOW)]).toEqual([name, []]);
		}
	});

	test('a disabled EPC timer, APM 128+ and a sleep reading older than a week keep an Always On host', () => {
		const db = openMemoryDb();
		poolStatus(db, ['pool2']);
		const id = drive(db, '/dev/sdb', 'pool2', 'ALWAYS ON');
		db.prepare('UPDATE disks SET epc = ?, adv_power_mgmt = ? WHERE id = ?').run(
			JSON.stringify({ supported: true, standby_z: { enabled: false, ms: 0 } }),
			'254',
			id,
		);
		insertState(db, '/dev/sdb', 'STANDBY', 'sleep', NOW - 8 * 86_400);
		insertState(db, '/dev/sdb', 'ACTIVE', 'spinning', NOW - 8 * 86_400 + 60);
		expect(hostPools(db, NOW)).toEqual([{ pool: 'pool2', kind: 'always_on' }]);
	});

	test('nothing known: no hosts', () => {
		expect(hostPools(openMemoryDb(), NOW)).toEqual([]);
	});
});

describe('remedyInputs', () => {
	test('reads the stamped TrueNAS release, null when absent', () => {
		const db = openMemoryDb();
		expect(remedyInputs(db, NOW).version).toBeNull();
		upsertConfig(db, { [TRUENAS_VERSION_KEY]: '25.10.7' });
		expect(remedyInputs(db, NOW).version).toBe('25.10.7');
	});

	test('runs against a read-only database: the read side never writes', () => {
		const dir = mkdtempSync(join(tmpdir(), 'remedies-ro-'));
		try {
			const path = join(dir, 'spinwatch.db');
			const rw = openDb(path);
			recording(rw);
			poolStatus(rw, ['tank', 'fast']);
			quiet(rw, drive(rw, '/dev/sda', 'tank'));
			upsertConfig(rw, { [TRUENAS_VERSION_KEY]: '25.10.7' });
			rw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
			rw.close();
			const ro = new Database(path, { readonly: true });
			const inputs = remedyInputs(ro, NOW, 30);
			ro.close();
			expect(inputs.enabled).toBe(true);
			expect(inputs.evidence.length).toBeGreaterThan(0);
			expect(inputs.context.hostPools).toEqual([{ pool: 'fast', kind: 'ssd' }]);
		} finally {
			rmSync(dir, { recursive: true });
		}
	});

	test('PATCH /api/config cannot set the TrueNAS release', async () => {
		const db = openMemoryDb();
		const app = apiRoutes(db, new EventStream());
		const res = await app.request('/config', {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ [TRUENAS_VERSION_KEY]: '25.10.7', retention_days: '30' }),
		});
		expect(res.status).toBe(400);
		expect(remedyInputs(db, NOW).version).toBeNull();
	});

	test('with the kill switch off it reads nothing else', () => {
		const db = openMemoryDb();
		recording(db);
		quiet(db, drive(db, '/dev/sda', 'tank'));
		upsertConfig(db, { system_changes_enabled: 'false' });
		expect(remedyInputs(db, NOW)).toEqual({ enabled: false, evidence: [], context: { hostPools: [] }, version: null });
	});
});

describe('GET /remedies', () => {
	async function get(db: Db): Promise<SystemChanges> {
		const res = await apiRoutes(db, new EventStream(), null, undefined, undefined, () => 30).request(
			'http://x/remedies',
		);
		expect(res.status).toBe(200);
		return (await res.json()) as SystemChanges;
	}

	test('offers the spin-down remedy on a flagged drive, with a script for the SSD pool', async () => {
		const db = openMemoryDb();
		recording(db);
		poolStatus(db, ['fast', 'tank']);
		quiet(db, drive(db, '/dev/sda', 'tank'));
		const body = await get(db);
		const r = body.remedies.find(x => x.id === 'truenas-spindown')!;
		expect(body.enabled).toBe(true);
		expect(r.offered).toBe(true);
		expect(r.evidence.map(e => e.pool)).toEqual(['tank']);
		expect(r.diy.variants[0]!.host.path).toBe('/mnt/fast/spinwatch/spindown.sh');
		expect(r.managed.available).toBe(false);
	});

	test('no flag: not seen, but the steps are still served', async () => {
		const db = openMemoryDb();
		recording(db);
		quiet(db, drive(db, '/dev/sda', 'tank'), 10);
		const r = (await get(db)).remedies[0]!;
		expect(r.offered).toBe(false);
		expect(r.diy.variants.length).toBeGreaterThan(0);
	});

	test('the kill switch empties the answer', async () => {
		const db = openMemoryDb();
		recording(db);
		quiet(db, drive(db, '/dev/sda', 'tank'));
		upsertConfig(db, { system_changes_enabled: 'false' });
		expect(await get(db)).toEqual({ enabled: false, remedies: [] });
		upsertConfig(db, { system_changes_enabled: 'true' });
		expect((await get(db)).enabled).toBe(true);
	});
});
