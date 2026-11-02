// Log levels and log lines shared by the server and the Logs/Settings pages (#34, #400).

export const LOG_LEVEL_NAMES = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevelName = (typeof LOG_LEVEL_NAMES)[number];

export const LOG_SERVICES = ['core', 'probe'] as const;
export type LogService = (typeof LOG_SERVICES)[number];

/** `unreachable`: the probe did not answer. `unreported`: it answered, but predates reporting its level. */
export type LogLevelReport = 'ok' | 'unreachable' | 'unreported';

export type ServiceLogLevel = {
	/** The level saved in Settings; null means the service's own `LOG_LEVEL` applies. */
	stored: LogLevelName | null;
	/** The level the service is running at now; null unless `report` is `ok`. */
	current: LogLevelName | null;
	/** What the service's `LOG_LEVEL` gave it at boot, which clearing returns to; null when unknown. */
	boot: LogLevelName | null;
	report: LogLevelReport;
};

export type LogLevels = Record<LogService, ServiceLogLevel>;

export type LogLevelSaveResult = LogLevels & {
	/** False when the change is stored but the probe did not take it yet; the poll loop retries. */
	delivered: boolean;
};

/** The level a service should be running at: the stored one, else its boot level. */
export function targetLogLevel(level: ServiceLogLevel): LogLevelName | null {
	return level.stored ?? level.boot;
}

export type LogLine = {
	time: number;
	level: string; // "DEBUG" | "INFO" | "WARN" | "ERROR"
	msg: string;
	source: LogService;
	attrs?: Record<string, unknown>;
};

export type LogsPage = {
	entries: LogLine[];
	has_more: boolean;
	/** Pass back as `cursor` for the next, older page; null when there is none. */
	next_cursor: string | null;
};
