import { DIAGNOSTIC_LOG_HOURS, type LogLine, type LogService } from '@spinwatch/shared';
import { parseLogLevel } from '../log';
import { hasLogFiles, readLogSample } from '../logs';
import type { DiagnosticAlias } from './aliases';
import { maskText } from './maskText';

const ATTRIBUTION_ENDPOINTS = [
	['/events/query', 'file'],
	['/zfs/activity', 'zfs'],
	['/zfs/txgs', 'txg'],
	['/journal/query', 'journal'],
] as const;

// Only exact template matches can enter the report. The original message and
// attributes can contain interpolated host data, including in errors.
const messages = {
	core: [
		'api error',
		'auth enabled',
		'spinwatch-core listening',
		'database could not be opened or upgraded',
		'database import failed',
		'core log level changed',
		'poller wired to probe',
		'probe ready',
		'waiting for probe',
		'poll tick failed',
		'first poll tick failed; the loop will retry',
		'probe /diskstats/query failed; wake recorded without platter evidence',
		'probe /diagnostics failed; compat detail unavailable',
		'probe /zfs/snapshots failed; snapshot attribution skipped',
		'probe /smb/sessions failed; wake recorded without SMB clients',
		'probe has not read pool membership yet; drive polling waits for it',
		'probe is in diagnostic mode; drive polling is suspended',
		'probe watch paths',
		'maintenance sampling failed for pool',
		'drive identity changed under a live device path; pool monitoring stopped until restart',
		'registerDisk failed',
		'insertState failed',
		'state change',
		'unrecognised power state',
		'power-poll coverage write failed',
		'platter I/O write failed',
		'insertWake failed',
		'joinWake failed',
		'drive woke',
		'continuous attribution enabled',
		'continuous attribution disabled; finalizing sessions',
		'continuous sampler tick failed',
		'probe event buffer overflowed; some continuous activity was lost',
		'probe capture queue overflowed; file activity was lost before it reached the buffer',
		'io_sessions flush failed',
		'io_sessions final flush failed',
		'failed to stamp platform status',
		'could not install the platform credential on the probe',
		'remedy action failed',
		...ATTRIBUTION_ENDPOINTS.flatMap(([endpoint, kind]) => [
			`probe ${endpoint} failed; ${kind} attribution skipped`,
			`probe ${endpoint} returned unusable data; ${kind} attribution skipped`,
		]),
	],
	probe: [
		'probe starting',
		'probe listening',
		'probe stopped',
		'server error',
		'preflight passed',
		'preflight failed — starting in diagnostic mode; functional endpoints will return 503 until these are fixed',
		'preflight check fail',
		'preflight check warn',
		'no monitored devices; functional endpoints return 503 until pool members appear',
		'pool members found, leaving diagnostic mode',
		'log level changed',
		'sensor exited unexpectedly; restarting',
		'drive not polled',
		'power mode unreadable',
		'pool health read failed; pool listed as unreadable',
		'pools query',
		'standby requested',
		'standby failed',
		'fanotify_mark skipped: statfs failed',
		'fanotify_mark failed',
		'fanotify queue overflowed; events were lost',
		'mount watch stopped',
		'wake attribution query',
		'attribution summary',
		'attributed event',
		'diskstats query',
		'journal query',
		'journal query failed',
		'zfs activity query',
		'zfs txgs query',
		'zfs snapshots query',
		'zfs atime read failed',
		'zpool status failed; scrub/resilver/trim detection unavailable for this pool',
		'zpool events follower fell behind the kernel ring; events lost',
		'zpool events follower exited, restarting. Scan start/finish times fall back to zpool status sampling meanwhile',
		'smbstatus query failed',
		'middleware job feed not started',
	],
} satisfies Record<LogService, string[]>;

export const LOG_MESSAGES = messages;

const legacyProbeMessages = ['pool health read failed; pool omitted from /pools'];

const MESSAGE_CATALOG = {
	core: new Map(messages.core.map(message => [message, message])),
	probe: new Map([...messages.probe, ...legacyProbeMessages].map(message => [message, message])),
};

const SENSORS = [
	'fanotify',
	'zfs',
	'zevents',
	'zfs-statechange',
	'txg',
	'platform',
	'diskstats',
	'discovery',
	'containers',
];
const METRICS = [
	'attributions',
	'events',
	'events_found',
	'dropped',
	'distinct',
	'found',
	'retry_in_ms',
	'window_seconds',
];
const POWER_STATES = [
	'ACTIVE',
	'IDLE',
	'IDLE_A',
	'IDLE_B',
	'IDLE_C',
	'STANDBY',
	'STANDBY_Y',
	'STANDBY_Z',
	'SLEEP',
	'UNREADABLE',
	'UNSUPPORTED',
	'UNKNOWN',
];

const PROBE_ENDPOINTS = [
	'/diagnostics',
	'/diskstats/query',
	'/drives',
	'/events/drain',
	'/events/query',
	'/health',
	'/info',
	'/journal/query',
	'/loglevel',
	'/platform/attachments',
	'/platform/credential',
	'/platform/jobs',
	'/platform/schedules',
	'/platform/tagged',
	'/pools',
	'/remedies/action',
	'/sleep',
	'/smb/sessions',
	'/zfs/activity',
	'/zfs/atime',
	'/zfs/snapshots',
	'/zfs/txgs',
];

const ERROR_PATTERNS = [
	['timeout', /\b(?:ETIMEDOUT|timed out|timeout|deadline exceeded)\b/i],
	['connection_refused', /\b(?:ECONNREFUSED|connection refused)\b/i],
	['permission_denied', /\b(?:EACCES|EPERM|permission denied|operation not permitted)\b/i],
	['unavailable', /\b(?:ENOENT|ENODEV|no such file or directory|no such device)\b/i],
	['no_space', /\b(?:ENOSPC|no space left on device)\b/i],
	['io_error', /\b(?:EIO|input\/output error)\b/i],
	['database_busy', /\b(?:SQLITE_BUSY|database is locked)\b/i],
] as const;

export type LogContext = { alias: DiagnosticAlias; diskByDevice: Map<string, number>; identifiers: boolean };

function deviceLabel(value: string, { alias, diskByDevice }: LogContext) {
	const disk = diskByDevice.get(value.startsWith('/dev/') ? value : `/dev/${value}`);
	return disk === undefined ? alias('device', value) : alias('disk', disk);
}

function logDetails(entry: LogLine, context: LogContext) {
	const { alias } = context;
	const attrs = entry.attrs ?? {};
	const rawError = typeof attrs.err === 'string' ? attrs.err : '';
	const error = rawError.slice(0, 2048);
	const httpStatus = /^probe \/[^\s]*: status ([1-5]\d\d)(?:$| — )/.exec(error)?.[1];
	const endpointPath = /^probe (\/[a-z0-9/_-]+)/.exec(error)?.[1];
	const endpoint = PROBE_ENDPOINTS.find(value => value === endpointPath);
	const errorKind = ERROR_PATTERNS.find(([, pattern]) => pattern.test(error))?.[0];
	const sensor = SENSORS.find(value => value === attrs.sensor);
	const from = entry.msg === 'state change' ? POWER_STATES.find(value => value === attrs.from) : undefined;
	const to = entry.msg === 'state change' ? POWER_STATES.find(value => value === attrs.to) : undefined;
	const pool = typeof attrs.pool === 'string' && alias('pool', attrs.pool);
	const device = typeof attrs.device === 'string' && attrs.device && deviceLabel(attrs.device, context);
	const devices = Array.isArray(attrs.devices)
		? attrs.devices
				.slice(0, 64)
				.flatMap(value => (typeof value === 'string' && value ? [deviceLabel(value, context)] : []))
		: [];
	const metrics = Object.fromEntries(
		METRICS.flatMap(key => {
			const value = attrs[key];
			return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 10_000_000
				? [[key, value]]
				: [];
		}),
	);
	return {
		...(pool && { pool }),
		...(device && { device }),
		...(devices.length > 0 && { devices }),
		...(sensor && { sensor }),
		...(from && { from_state: from }),
		...(to && { to_state: to }),
		...(endpoint && { probe_endpoint: endpoint }),
		...(httpStatus && { http_status: Number(httpStatus) }),
		...(error && { error_kind: errorKind ?? (httpStatus ? 'http_error' : 'unclassified') }),
		...(Object.keys(metrics).length > 0 && { metrics }),
		...(context.identifiers && error && { error: maskText(rawError).slice(0, 2048) }),
	};
}

async function collectService(logDir: string, source: LogService, context: LogContext, now: number) {
	const filesFound = !!logDir && hasLogFiles(logDir, [source]);
	const { entries, truncated } = filesFound
		? await readLogSample(logDir, source, now - DIAGNOSTIC_LOG_HOURS * 60 * 60 * 1000, now)
		: { entries: [], truncated: false };
	return {
		files_found: filesFound,
		truncated,
		entries: entries.map(entry => {
			const raw = typeof entry.msg === 'string' ? entry.msg : '';
			const event = MESSAGE_CATALOG[source].get(raw);
			return {
				age_seconds: Math.floor((now - entry.time) / 1000),
				level: parseLogLevel(entry.level) ?? 'unknown',
				event: event ?? null,
				...(!event && raw && { message_ref: context.alias('log-message', raw) }),
				...(!event && raw && context.identifiers && { message: maskText(raw).slice(0, 2048) }),
				...((event || context.identifiers) && logDetails(entry, context)),
			};
		}),
	};
}

export const LOG_ENUMS = [
	...messages.core,
	...messages.probe,
	...legacyProbeMessages,
	...SENSORS,
	...POWER_STATES,
	...PROBE_ENDPOINTS,
	...ERROR_PATTERNS.map(([kind]) => kind),
	'http_error',
	'unclassified',
	'debug',
	'info',
	'warn',
	'error',
	'unknown',
];

export async function collectDiagnosticLogs(logDir: string, context: LogContext, now: number) {
	const core = await collectService(logDir, 'core', context, now);
	const probe = await collectService(logDir, 'probe', context, now);
	return { window_hours: DIAGNOSTIC_LOG_HOURS, file_logging_configured: !!logDir, core, probe };
}
