import type { Database } from 'bun:sqlite';
import { isCatalogSpecName } from '@spinwatch/hdddb';
import { DIAGNOSTIC_IDENTIFIERS } from '@spinwatch/shared';
import { guidanceById, programById } from '../poller/attribution/knowledge/registry';
import { ACTIVITY_ENUMS, CAPTURE_ENUMS, CAPTURE_VERDICT_ENUMS, WRITER_TRACING_ENUMS } from './activity';
import { ALIAS_LABEL, type DiagnosticAlias } from './aliases';
import { DRIVE_ENUMS } from './drives';
import { LOG_ENUMS } from './logs';
import { PROCESS_ENUMS } from './processes';
import { maskText } from './maskText';

// Every key the collectors write. A data value used as a key (a process name, a model) is refused
// because it is not here, whatever its spelling.
const FIELD_KEYS = new Set([
	'schema_version',
	'spinwatch_version',
	'spinwatch_commit',
	'identifiers',
	'sections',
	'drives',
	'activity',
	'processes',
	'logs',
	'disks',
	'topology_status',
	'pools',
	'truncated',
	'id',
	'pool',
	'active',
	'model_present',
	'catalog_spec',
	'last_seen_age_minutes',
	'tier',
	'state_age_minutes',
	'vdev_state',
	'read_errors',
	'write_errors',
	'checksum_errors',
	'health',
	'leaves',
	'disk',
	'group',
	'group_kind',
	'role',
	'rotational',
	'state',
	'window_days',
	'collection',
	'file_attribution_enabled',
	'continuous_attribution_enabled',
	'poll_interval_seconds',
	'wake_window_seconds',
	'watch_path_count',
	'probe_compatible',
	'consecutive_query_failures',
	'capture_verdict',
	'missing_hook_count',
	'writer_tracing',
	'capture_coverage',
	'writers',
	'covered',
	'gap_seconds',
	'wakes_truncated',
	'wakes',
	'age_minutes',
	'disks_truncated',
	'sampled',
	'counter_reset',
	'reads',
	'writes',
	'txg_commits',
	'sectors_read',
	'sectors_written',
	'io_ticks',
	'sample_start_offset_seconds',
	'sample_end_offset_seconds',
	'attributions_truncated',
	'attributions',
	'source',
	'catalog_cause',
	'process',
	'dataset',
	'confidence',
	'score',
	'primary',
	'relation',
	'first_event_offset_seconds',
	'last_event_offset_seconds',
	'io_sessions_truncated',
	'io_sessions',
	'last_sample_age_minutes',
	'duration_seconds',
	'active_seconds',
	'capture',
	'samples',
	'open',
	'total',
	'items',
	'recognition',
	'program_id',
	'captured',
	'command_line',
	'parent_process',
	'container_id',
	'container_name',
	'runtime',
	'user_id',
	'sample_path',
	'container_image',
	'compose_project',
	'compose_service',
	'cgroup_path',
	'window_hours',
	'file_logging_configured',
	'core',
	'probe',
	'files_found',
	'entries',
	'age_seconds',
	'level',
	'event',
	'message_ref',
	'device',
	'devices',
	'sensor',
	'from_state',
	'to_state',
	'probe_endpoint',
	'http_status',
	'error_kind',
	'metrics',
	'events',
	'events_found',
	'dropped',
	'distinct',
	'found',
	'retry_in_ms',
	'window_seconds',
	'file',
	'zfs',
	'txg',
	'journal',
]);
const LABEL_KEYS = new Set(['id', 'pool', 'disk', 'group', 'device', 'devices', 'dataset', 'process', 'message_ref']);
const VALUE_KEYS: Record<string, ReadonlySet<string>> = {
	health: new Set(DRIVE_ENUMS),
	vdev_state: new Set(DRIVE_ENUMS),
	state: new Set(DRIVE_ENUMS),
	tier: new Set(DRIVE_ENUMS),
	role: new Set(DRIVE_ENUMS),
	group_kind: new Set(DRIVE_ENUMS),
	topology_status: new Set(DRIVE_ENUMS),
	confidence: new Set(ACTIVITY_ENUMS),
	source: new Set(ACTIVITY_ENUMS),
	relation: new Set(ACTIVITY_ENUMS),
	capture: new Set(CAPTURE_ENUMS),
	capture_verdict: new Set(CAPTURE_VERDICT_ENUMS),
	writer_tracing: new Set(WRITER_TRACING_ENUMS),
	recognition: new Set(PROCESS_ENUMS),
	event: new Set(LOG_ENUMS),
	probe_endpoint: new Set(LOG_ENUMS),
	sensor: new Set(LOG_ENUMS),
	from_state: new Set(LOG_ENUMS),
	to_state: new Set(LOG_ENUMS),
	error_kind: new Set(LOG_ENUMS),
	level: new Set(LOG_ENUMS),
	identifiers: new Set(DIAGNOSTIC_IDENTIFIERS),
};

function allowedString(key: string, value: string): boolean {
	switch (key) {
		case 'catalog_spec':
			return isCatalogSpecName(value);
		case 'program_id':
			return programById(value) !== undefined;
		case 'catalog_cause':
			return guidanceById(value) !== undefined;
		case 'spinwatch_version':
		case 'spinwatch_commit':
			return true;
		default:
			if (LABEL_KEYS.has(key) && ALIAS_LABEL.test(value)) return true;
			return VALUE_KEYS[key]?.has(value) ?? false;
	}
}

// A labelled report may hold only labels, enum values and catalog names. Returns the
// path of the first value that is none of those, so the route can refuse the report.
export function findUnlabelledValue(value: unknown, path = '$', key = ''): string | null {
	if (typeof value === 'string') return allowedString(key, value) ? null : path;
	if (Array.isArray(value)) {
		for (const [i, item] of value.entries()) {
			const found = findUnlabelledValue(item, `${path}[${i}]`, key);
			if (found) return found;
		}
		return null;
	}
	if (value && typeof value === 'object') {
		for (const [k, item] of Object.entries(value)) {
			if (!FIELD_KEYS.has(k)) return `${path}.<key>`;
			const found = findUnlabelledValue(item, `${path}.${k}`, k);
			if (found) return found;
		}
	}
	return null;
}

type DiskRow = { id: number; model: string | null; serial: string | null; label: string | null; device: string | null };
type IdentityRow = Record<string, string | number | null> & { id: number };

const IDENTITY_FIELDS = [
	'raw_process',
	'process',
	'parent_process',
	'command_line',
	'runtime',
	'user_id',
	'container_id',
	'container_name',
	'container_image',
	'compose_project',
	'compose_service',
	'cgroup_path',
	'sample_path',
] as const;

function compact(row: Record<string, unknown>) {
	return Object.fromEntries(
		Object.entries(row).flatMap(([k, v]) =>
			v === null || v === '' ? [] : [[k, k === 'command_line' && typeof v === 'string' ? maskText(v) : v]],
		),
	);
}

// What each label stands for, for a report the user chose to send with real names.
export function identifierLegend(db: Database, alias: DiagnosticAlias): Record<string, unknown> {
	const disk = db.prepare(`SELECT d.id, d.model, d.serial, d.label, m.device FROM disks d
		LEFT JOIN pool_memberships m ON m.disk_id = d.id AND m.left_at IS NULL WHERE d.id = ?`);
	const identity = db.prepare(`SELECT id, ${IDENTITY_FIELDS.join(', ')} FROM attribution_identities WHERE id = ?`);
	const legend: Record<string, unknown> = {};
	for (const { label, kind, value } of alias.entries()) {
		if (kind === 'wake') continue;
		if (kind === 'disk') {
			const row = disk.get(value) as DiskRow | null;
			if (row) legend[label] = compact({ device: row.device, model: row.model, serial: row.serial, label: row.label });
		} else if (kind === 'process') {
			const row = identity.get(value) as IdentityRow | null;
			if (row) legend[label] = compact(Object.fromEntries(IDENTITY_FIELDS.map(f => [f, row[f] ?? null])));
		} else if (kind === 'leaf' || kind === 'group') {
			legend[label] = String(value).split('\0')[1] ?? '';
		} else if (kind !== 'log-message') {
			legend[label] = String(value);
		}
	}
	return legend;
}
