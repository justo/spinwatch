export type NumberKey =
	| 'poll_interval_seconds'
	| 'ping_interval_seconds'
	| 'epc_recheck_hours'
	| 'attribution_window_seconds'
	| 'continuous_sample_interval_seconds'
	| 'session_gap_seconds'
	| 'retention_days'
	| 'continuous_retention_days'
	| 'platter_io_retention_days';

type NumberSetting = {
	label: string;
	help: string;
	unit: string;
	fallback: string;
	// What the server accepts (`OPERATOR_CONFIG_KEYS`), or the narrower range it clamps to.
	min: number;
	max?: number;
	// The input's own range, which only steers its stepper: a value outside it still saves.
	stepper: { min: number; max: number; step: number };
};

export const NUMBER_SETTINGS: Record<NumberKey, NumberSetting> = {
	poll_interval_seconds: {
		label: 'Poll interval',
		help: "How often to query each drive's power state",
		unit: 'seconds',
		fallback: '30',
		min: 1,
		max: 86_400,
		stepper: { min: 5, max: 300, step: 5 },
	},
	ping_interval_seconds: {
		label: 'Heartbeat interval',
		help: 'How often the sidebar status updates',
		unit: 'seconds',
		fallback: '5',
		min: 1,
		max: 86_400,
		stepper: { min: 1, max: 60, step: 1 },
	},
	epc_recheck_hours: {
		label: 'EPC timer recheck',
		help: "How often to re-read each drive's power timers",
		unit: 'hours',
		fallback: '6',
		min: 1,
		stepper: { min: 1, max: 720, step: 1 },
	},
	attribution_window_seconds: {
		label: 'Attribution window',
		help: 'Time around a wake to read ZFS, journal, snapshot and disk I/O context, and to join drive wakes on one pool',
		unit: 'seconds',
		fallback: '5',
		min: 1,
		stepper: { min: 1, max: 60, step: 1 },
	},
	continuous_sample_interval_seconds: {
		label: 'Sample interval',
		help: 'How often to read new I/O',
		unit: 'seconds',
		fallback: '10',
		min: 1,
		max: 86_400,
		stepper: { min: 1, max: 60, step: 1 },
	},
	session_gap_seconds: {
		label: 'Session gap',
		help: 'Idle time that ends a session',
		unit: 'seconds',
		fallback: '120',
		min: 1,
		stepper: { min: 10, max: 3600, step: 10 },
	},
	retention_days: {
		label: 'Drive history',
		help: 'Power states and wakes. 0 = forever',
		unit: 'days',
		fallback: '0',
		min: 0,
		stepper: { min: 0, max: 3650, step: 1 },
	},
	continuous_retention_days: {
		label: 'Activity sessions',
		help: 'What kept each pool busy. 0 = forever',
		unit: 'days',
		fallback: '7',
		min: 0,
		stepper: { min: 0, max: 365, step: 1 },
	},
	platter_io_retention_days: {
		label: 'Platter I/O',
		help: 'Per-minute disk I/O',
		unit: 'days',
		fallback: '30',
		min: 1,
		max: 365,
		stepper: { min: 1, max: 365, step: 1 },
	},
};

export const NUMBER_KEYS = Object.keys(NUMBER_SETTINGS) as NumberKey[];

const LARGEST = 999_999_999;

// The value to store, or null when it is not one the server would take.
export function parseNumber(key: NumberKey, raw: string): string | null {
	const { min, max = LARGEST } = NUMBER_SETTINGS[key];
	const n = raw.trim() === '' ? NaN : Number(raw);
	return Number.isInteger(n) && n >= min && n <= max ? String(n) : null;
}

export function numberHint(key: NumberKey): string {
	const { min, max } = NUMBER_SETTINGS[key];
	return max === undefined
		? `Enter a whole number, ${min} or more`
		: `Enter a whole number from ${min} to ${max.toLocaleString('en-US')}`;
}

export function formatNumber(key: NumberKey, value: string): string {
	const { unit, min } = NUMBER_SETTINGS[key];
	if (value === '0' && min === 0) return 'forever';
	return `${value} ${value === '1' ? unit.slice(0, -1) : unit}`;
}
