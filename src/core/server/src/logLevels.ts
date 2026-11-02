import type { Database } from 'bun:sqlite';
import type { LogLevelName, LogLevelSaveResult, LogLevels, LogService } from '@spinwatch/shared';
import type { ProbeClient } from './poller/probe-client';
import { getStoredLogLevel, setStoredLogLevel } from './db/queries/logLevels';
import { bootLogLevel, errString, log, parseLogLevel, type CoreLogger } from './log';

// The Settings control behind /api/log-levels (#400). Core's level applies in
// process; the probe's is pushed now and replayed by poller/loop/logLevel.ts.

const PROBE_CALL_TIMEOUT_MS = 3_000;

// At boot and after a database import or reset, which can change the stored row.
export function applyStoredCoreLevel(db: Database, logger: CoreLogger = log): void {
	try {
		logger.setLevel(getStoredLogLevel(db, 'core') ?? bootLogLevel());
	} catch (e) {
		logger.warn('failed to read the stored core log level', { err: e });
	}
}

async function probeLevel(probe: ProbeClient | null | undefined): Promise<LogLevelName | null> {
	if (!probe) return null;
	try {
		return parseLogLevel((await probe.info(AbortSignal.timeout(PROBE_CALL_TIMEOUT_MS))).log_level);
	} catch {
		return null;
	}
}

export async function readLogLevels(
	db: Database,
	probe: ProbeClient | null | undefined,
	logger: CoreLogger = log,
): Promise<LogLevels> {
	return {
		core: { stored: getStoredLogLevel(db, 'core'), current: logger.getLevel() },
		probe: { stored: getStoredLogLevel(db, 'probe'), current: await probeLevel(probe) },
	};
}

export async function saveLogLevel(
	db: Database,
	probe: ProbeClient | null | undefined,
	service: LogService,
	level: LogLevelName,
	logger: CoreLogger = log,
): Promise<LogLevelSaveResult> {
	setStoredLogLevel(db, service, level);
	let delivered = true;
	if (service === 'core') {
		logger.setLevel(level);
		logger.info('core log level changed', { to: level });
	} else {
		delivered = false;
		if (probe) {
			try {
				await probe.setLogLevel(level, AbortSignal.timeout(PROBE_CALL_TIMEOUT_MS));
				delivered = true;
				logger.info('set the probe log level', { to: level, via: 'settings' });
			} catch (e) {
				logger.warn('stored the probe log level but could not set it yet; the poll loop will retry', {
					to: level,
					err: errString(e),
				});
			}
		}
	}
	return { ...(await readLogLevels(db, probe, logger)), delivered };
}
