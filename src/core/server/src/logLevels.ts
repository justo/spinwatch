import type { Database } from 'bun:sqlite';
import type { LogLevelName, LogLevelSaveResult, LogLevels, LogService, ServiceLogLevel } from '@spinwatch/shared';
import type { ProbeClient } from './poller/probe-client';
import { clearStoredLogLevel, getStoredLogLevel, setStoredLogLevel } from './db/queries/logLevels';
import { errString, log, parseLogLevel, type CoreLogger } from './log';

// The Settings control behind /api/log-levels (#400). Core's level applies in
// process; the probe's is pushed now and replayed by poller/loop/logLevel.ts.

const PROBE_CALL_TIMEOUT_MS = 3_000;

// At boot and after a database import or reset, which can change the stored row.
export function applyStoredCoreLevel(db: Database, logger: CoreLogger = log, because?: string): void {
	try {
		logger.changeLevel(getStoredLogLevel(db, 'core') ?? logger.bootLevel, because ? { because } : undefined);
	} catch (e) {
		logger.warn('failed to read the stored core log level', { err: e });
	}
}

// For onDatabaseReplaced: the level is re-read even when renewing the poller throws.
export function afterDatabaseReplaced(db: Database, renewSession: () => void, logger: CoreLogger = log): () => void {
	return () => {
		try {
			renewSession();
		} finally {
			applyStoredCoreLevel(db, logger, 'database replaced');
		}
	};
}

type Running = { current: LogLevelName | null; boot: LogLevelName | null };

// Both null when /info cannot be read.
async function probeRunning(probe: ProbeClient | null | undefined): Promise<Running> {
	if (!probe) return { current: null, boot: null };
	try {
		const info = await probe.info(AbortSignal.timeout(PROBE_CALL_TIMEOUT_MS));
		return { current: parseLogLevel(info.log_level), boot: parseLogLevel(info.log_level_boot) };
	} catch {
		return { current: null, boot: null };
	}
}

function serviceLevel(stored: LogLevelName | null, { current, boot }: Running): ServiceLogLevel {
	return { stored, current, boot, applied: current !== null && current === (stored ?? boot) };
}

export async function readLogLevels(
	db: Database,
	probe: ProbeClient | null | undefined,
	logger: CoreLogger = log,
): Promise<LogLevels> {
	return {
		core: serviceLevel(getStoredLogLevel(db, 'core'), { current: logger.getLevel(), boot: logger.bootLevel }),
		probe: serviceLevel(getStoredLogLevel(db, 'probe'), await probeRunning(probe)),
	};
}

async function pushToProbe(
	probe: ProbeClient | null | undefined,
	level: LogLevelName | null,
	logger: CoreLogger,
): Promise<boolean> {
	if (!probe || !level) return false;
	try {
		await probe.setLogLevel(level, AbortSignal.timeout(PROBE_CALL_TIMEOUT_MS));
		logger.info('set the probe log level', { to: level, because: 'changed in Settings' });
		return true;
	} catch (e) {
		logger.warn('could not set the probe log level yet; the poll loop will retry', { to: level, err: errString(e) });
		return false;
	}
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
	if (service === 'core') logger.changeLevel(level, { because: 'set in Settings' });
	else delivered = await pushToProbe(probe, level, logger);
	return { ...(await readLogLevels(db, probe, logger)), delivered };
}

// Back to the container's LOG_LEVEL. The probe's comes from its /info; a probe
// that does not answer is restored by the poll loop once it does.
export async function clearLogLevel(
	db: Database,
	probe: ProbeClient | null | undefined,
	service: LogService,
	logger: CoreLogger = log,
): Promise<LogLevelSaveResult> {
	clearStoredLogLevel(db, service);
	if (service === 'core') {
		logger.changeLevel(logger.bootLevel, { because: 'cleared in Settings; back to LOG_LEVEL' });
		return { ...(await readLogLevels(db, probe, logger)), delivered: true };
	}
	const before = await probeRunning(probe);
	const delivered = before.current !== null && before.current === before.boot;
	const pushed = delivered || (await pushToProbe(probe, before.boot, logger));
	return { ...(await readLogLevels(db, probe, logger)), delivered: pushed };
}
