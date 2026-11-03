// Log levels and log lines shared by the server and the Logs/Settings pages (#34, #400).

export const LOG_LEVEL_NAMES = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevelName = (typeof LOG_LEVEL_NAMES)[number];

export const LOG_SERVICES = ['core', 'probe'] as const;
export type LogService = (typeof LOG_SERVICES)[number];

export type ServiceLogLevel = {
	/** The level saved in Settings; null means the service's own `LOG_LEVEL` applies. */
	stored: LogLevelName | null;
	/** The level the service is running at now; null when the probe did not answer. */
	current: LogLevelName | null;
	/** What the service's `LOG_LEVEL` gave it at boot, which clearing returns to; null when the probe did not answer. */
	boot: LogLevelName | null;
	/** Whether `current` is the stored level, or the boot level when none is stored. */
	applied: boolean;
};

export type LogLevels = Record<LogService, ServiceLogLevel>;

export type LogLevelSaveResult = LogLevels & {
	/** False when the change is stored but the probe did not take it yet; the poll loop retries. */
	delivered: boolean;
};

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
