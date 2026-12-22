import type { Database } from 'bun:sqlite';

// Consecutive-failure tracking for the probe's attribution endpoints. The poll
// loop records the outcome of every real attribution query (skips — no pool,
// capture not active — record nothing); the counts are stamped into the config
// table so the alerts engine's attribution_failing rule can read them like any
// other config-derived signal. Counts persist across restarts on purpose: a
// broken endpoint is still broken after a reboot, and the next successful
// query resets its counter to zero either way.

export type AttributionQuerySource = 'capture' | 'zfs' | 'txg' | 'journal';

export const ATTRIBUTION_FAILURES_KEY = 'attribution_failures';

export type AttributionHealth = {
	record: (source: AttributionQuerySource, ok: boolean) => void;
};

type Counts = Record<AttributionQuerySource, number>;

const ZERO: Counts = { capture: 0, zfs: 0, txg: 0, journal: 0 };

export function readAttributionFailures(raw: string | undefined): Counts {
	if (!raw) return { ...ZERO };
	try {
		const parsed = JSON.parse(raw) as Partial<Counts>;
		return {
			capture: numberOr(parsed.capture),
			zfs: numberOr(parsed.zfs),
			txg: numberOr(parsed.txg),
			journal: numberOr(parsed.journal),
		};
	} catch {
		return { ...ZERO };
	}
}

export function createAttributionHealth(db: Database): AttributionHealth {
	// Loaded lazily from config on first record so a fresh poller resumes the
	// persisted counts instead of resetting them.
	let counts: Counts | null = null;

	const load = (): Counts => {
		const row = db.prepare('SELECT value FROM config WHERE key = ?').get(ATTRIBUTION_FAILURES_KEY) as {
			value: string;
		} | null;
		return readAttributionFailures(row?.value);
	};

	return {
		record(source, ok) {
			counts ??= load();
			const next = ok ? 0 : counts[source] + 1;
			if (next === counts[source]) return; // repeated success — nothing to write
			const updated = { ...counts, [source]: next };
			db.prepare(`
        INSERT INTO config (key, value, updated_at) VALUES (?, ?, unixepoch())
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(ATTRIBUTION_FAILURES_KEY, JSON.stringify(updated));
			// Only once stored: a failed write leaves the old count, so the next outcome retries it.
			counts = updated;
		},
	};
}

function numberOr(v: unknown): number {
	return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}
