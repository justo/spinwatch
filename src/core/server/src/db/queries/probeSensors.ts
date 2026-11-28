import type { Database } from 'bun:sqlite';
import type { ProbeSensorFailure } from '@spinwatch/shared';
import { probeContactIsFreshAt } from '../../presence';
import { deleteConfig, upsertConfig } from './config';

function sensorFailures(value: unknown): ProbeSensorFailure[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const failures = new Map<string, ProbeSensorFailure>();
	for (const row of value) {
		if (
			typeof row?.name !== 'string' ||
			!row.name ||
			!Number.isSafeInteger(row.failures) ||
			row.failures < 1 ||
			typeof row.last_error !== 'string' ||
			!Number.isSafeInteger(row.last_error_at) ||
			typeof row.running !== 'boolean'
		) {
			return undefined;
		}
		const { name, failures: count, last_error, last_error_at, running } = row;
		failures.set(name, { name, failures: count, last_error, last_error_at, running });
	}
	return [...failures.values()];
}

export function stampProbeContact(db: Database, at: number, report: unknown): void {
	const failures = sensorFailures(report);
	db.transaction(() => {
		upsertConfig(db, { probe_last_contact: String(at) });
		if (failures === undefined) deleteConfig(db, 'probe_sensor_failures');
		else upsertConfig(db, { probe_sensor_failures: JSON.stringify(failures) });
	})();
}

export function readProbeSensorFailures(config: Record<string, string | undefined>, now: number) {
	if (!config.probe_sensor_failures || !probeContactIsFreshAt(config, now)) return undefined;
	try {
		return sensorFailures(JSON.parse(config.probe_sensor_failures));
	} catch {
		return undefined;
	}
}
