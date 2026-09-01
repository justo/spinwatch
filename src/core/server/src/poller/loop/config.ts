import type { Database } from 'bun:sqlite';
import { getConfig } from '../../db';

const DEFAULTS = {
	pollIntervalSeconds: 30,
	pingIntervalSeconds: 5,
	attributionWindowSeconds: 30,
	attributionHighThresholdSeconds: 2,
	retentionDays: 0, // 0 = keep forever (no pruning)
	fatraceEnabled: true,
} as const;

export type Config = {
	pollIntervalSeconds: number;
	pingIntervalSeconds: number;
	attributionWindowSeconds: number;
	attributionHighThresholdSeconds: number;
	retentionDays: number;
	fatraceEnabled: boolean;
};

export function readConfig(db: Database): Config {
	const raw = getConfig(db);
	return {
		pollIntervalSeconds: parseIntOr(raw.poll_interval_seconds, DEFAULTS.pollIntervalSeconds),
		pingIntervalSeconds: parseIntOr(raw.ping_interval_seconds, DEFAULTS.pingIntervalSeconds),
		attributionWindowSeconds: parseIntOr(raw.attribution_window_seconds, DEFAULTS.attributionWindowSeconds),
		attributionHighThresholdSeconds: parseIntOr(
			raw.attribution_high_threshold_seconds,
			DEFAULTS.attributionHighThresholdSeconds,
		),
		retentionDays: parseIntOr(raw.retention_days, DEFAULTS.retentionDays),
		fatraceEnabled: raw.fatrace_enabled !== 'false',
	};
}

function parseIntOr(raw: string | undefined, fallback: number): number {
	if (!raw) return fallback;
	const parsed = parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
