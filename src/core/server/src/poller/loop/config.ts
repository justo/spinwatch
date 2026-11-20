import type { Database } from 'bun:sqlite';
import { getConfig } from '../../db';
import { clampPlatterRetentionDays, PLATTER_RETENTION_DEFAULT_DAYS } from '../../db/queries/platterIo';

export const DEFAULTS = {
	pollIntervalSeconds: 30,
	pingIntervalSeconds: 5,
	attributionWindowSeconds: 30,
	attributionHighThresholdSeconds: 2,
	retentionDays: 0, // 0 = keep forever (no pruning)
	fatraceEnabled: true,
	// Hours, matching the probe's own default. EPC timers move rarely — at most
	// a boot or a disk.update, and only on firmware that mirrors `hdparm -S`
	// (#226) — so this is a staleness bound, not a sampling rate (#238).
	epcRecheckHours: 6,
	platterIoRetentionDays: PLATTER_RETENTION_DEFAULT_DAYS,
} as const;

export type Config = {
	pollIntervalSeconds: number;
	pingIntervalSeconds: number;
	attributionWindowSeconds: number;
	attributionHighThresholdSeconds: number;
	retentionDays: number;
	fatraceEnabled: boolean;
	epcRecheckHours: number;
	platterIoRetentionDays: number;
};

export function readConfig(db: Database): Config {
	const raw = getConfig(db);
	return {
		pollIntervalSeconds: Math.min(parseIntOr(raw.poll_interval_seconds, DEFAULTS.pollIntervalSeconds), 86_400),
		pingIntervalSeconds: Math.min(parseIntOr(raw.ping_interval_seconds, DEFAULTS.pingIntervalSeconds), 86_400),
		attributionWindowSeconds: parseIntOr(raw.attribution_window_seconds, DEFAULTS.attributionWindowSeconds),
		attributionHighThresholdSeconds: parseIntOr(
			raw.attribution_high_threshold_seconds,
			DEFAULTS.attributionHighThresholdSeconds,
		),
		retentionDays: parseIntOr(raw.retention_days, DEFAULTS.retentionDays),
		fatraceEnabled: raw.fatrace_enabled !== 'false',
		epcRecheckHours: parseIntOr(raw.epc_recheck_hours, DEFAULTS.epcRecheckHours),
		platterIoRetentionDays: clampPlatterRetentionDays(
			parseIntOr(raw.platter_io_retention_days, DEFAULTS.platterIoRetentionDays),
		),
	};
}

function parseIntOr(raw: string | undefined, fallback: number): number {
	if (!raw) return fallback;
	const parsed = parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
