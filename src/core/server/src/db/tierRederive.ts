import type { Database } from 'bun:sqlite';
import { matchSpec, resolveTier, tierFingerprint } from '@spinwatch/hdddb';
import { bumpDataEpoch } from '../timeline/epoch';

// See the `src/db/tierRederive.ts` row in src/core/server/CLAUDE.md.

const FINGERPRINT = 'tier_fingerprint';
const NOTICE_SEEN_AT = 'notice_seen_at';

export type TierRederiveResult = {
	runId: number;
	fromFingerprint: string | null;
	toFingerprint: string;
	pairsMoved: number;
	rowsMoved: number;
};

export type TierChange = { rawState: string; from: string; to: string; readings: number };

export type TierNoticeDisk = {
	diskId: number;
	label: string | null;
	device: string | null;
	model: string | null;
	changes: TierChange[];
};

export type TierNotice = { since: number; empty: boolean; disks: TierNoticeDisk[] };

function getState(db: Database, key: string): string | null {
	const row = db.prepare('SELECT value FROM hdddb_state WHERE key = ?').get(key) as { value: string } | null;
	return row?.value ?? null;
}

function setState(db: Database, key: string, value: string): void {
	db.prepare(
		`INSERT INTO hdddb_state (key, value, updated_at) VALUES (?, ?, unixepoch())
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
	).run(key, value);
}

// Recorded wakes are left alone: they carry attributions, and only the tier of a reading is revised.
export function rederiveTiers(db: Database, now = Math.floor(Date.now() / 1000)): TierRederiveResult {
	const from = getState(db, FINGERPRINT);
	const groups = db
		.prepare(
			`SELECT s.disk_id, d.model, s.raw_state, s.tier
         FROM disk_states s JOIN disks d ON d.id = s.disk_id
        WHERE s.raw_state <> 'UNMONITORED'
        GROUP BY s.disk_id, s.raw_state, s.tier`,
		)
		.all() as { disk_id: number; model: string | null; raw_state: string; tier: string }[];
	const update = db.prepare('UPDATE disk_states SET tier = ? WHERE disk_id = ? AND raw_state = ? AND tier = ?');
	const record = db.prepare(
		`INSERT INTO tier_rederive_changes (run_id, disk_id, raw_state, old_tier, new_tier, rows_updated)
     VALUES (?, ?, ?, ?, ?, ?)`,
	);

	let runId = 0;
	let pairsMoved = 0;
	let rowsMoved = 0;
	db.transaction(() => {
		runId = Number(
			db
				.prepare('INSERT INTO tier_rederive_runs (at, from_fingerprint, to_fingerprint) VALUES (?, ?, ?)')
				.run(now, from, tierFingerprint).lastInsertRowid,
		);
		for (const g of groups) {
			const tier = resolveTier(g.raw_state, matchSpec(g.model));
			if (tier === g.tier) continue;
			const rows = update.run(tier, g.disk_id, g.raw_state, g.tier).changes;
			record.run(runId, g.disk_id, g.raw_state, g.tier, tier, rows);
			pairsMoved++;
			rowsMoved += rows;
		}
		setState(db, FINGERPRINT, tierFingerprint);
	})();

	if (rowsMoved > 0) bumpDataEpoch();
	return { runId, fromFingerprint: from, toFingerprint: tierFingerprint, pairsMoved, rowsMoved };
}

type Logger = { info: (msg: string, fields?: Record<string, unknown>) => void };

// Runs at boot and after an import: both can put rows tiered by another hdddb under this build.
export function rederiveTiersIfStale(db: Database, log: Logger, now?: number): TierRederiveResult | null {
	if (getState(db, FINGERPRINT) === tierFingerprint) return null;
	const result = rederiveTiers(db, now);
	log.info('drive database changed; stored power tiers re-derived', {
		pairs: result.pairsMoved,
		rows: result.rowsMoved,
		fingerprint: result.toFingerprint,
	});
	return result;
}

// A run with no previous fingerprint is the first under this feature, not news about an upgrade.
export function getTierNotice(db: Database): TierNotice {
	const seen = Number.parseInt(getState(db, NOTICE_SEEN_AT) ?? '0', 10);
	const since = Number.isFinite(seen) ? seen : 0;
	const rows = db
		.prepare(
			`SELECT c.disk_id, d.label, d.model, pm.device, c.raw_state, c.old_tier, c.new_tier,
              SUM(c.rows_updated) AS readings
         FROM tier_rederive_changes c
         JOIN tier_rederive_runs r ON r.id = c.run_id
         JOIN disks d ON d.id = c.disk_id
         LEFT JOIN pool_memberships pm ON pm.disk_id = d.id AND pm.left_at IS NULL
        WHERE r.at > ? AND r.from_fingerprint IS NOT NULL
        GROUP BY c.disk_id, c.raw_state, c.old_tier, c.new_tier
        ORDER BY pm.device IS NULL, pm.device, c.disk_id, c.raw_state, MIN(c.id)`,
		)
		.all(since) as {
		disk_id: number;
		label: string | null;
		model: string | null;
		device: string | null;
		raw_state: string;
		old_tier: string;
		new_tier: string;
		readings: number;
	}[];

	const disks = new Map<number, TierNoticeDisk>();
	for (const r of rows) {
		let disk = disks.get(r.disk_id);
		if (!disk) {
			disk = { diskId: r.disk_id, label: r.label, device: r.device, model: r.model, changes: [] };
			disks.set(r.disk_id, disk);
		}
		disk.changes.push({ rawState: r.raw_state, from: r.old_tier, to: r.new_tier, readings: Number(r.readings) });
	}
	return { since, empty: disks.size === 0, disks: [...disks.values()] };
}

export function dismissTierNotice(db: Database, now = Math.floor(Date.now() / 1000)): void {
	setState(db, NOTICE_SEEN_AT, String(now));
}
