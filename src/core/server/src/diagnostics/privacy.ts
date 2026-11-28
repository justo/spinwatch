import type { Database } from 'bun:sqlite';
import { matchSpec } from '@spinwatch/hdddb';
import { DIAGNOSTIC_IDENTIFIERS, DIAGNOSTIC_REASONS } from '@spinwatch/shared';
import { guidanceById, programById } from '../poller/attribution/knowledge/registry';
import { ACTIVITY_ENUMS } from './activity';
import { ALIAS_LABEL, type DiagnosticAlias } from './aliases';
import { DRIVE_ENUMS } from './drives';
import { LOG_ENUMS } from './logs';
import { PROCESS_ENUMS } from './processes';
import { redactSecrets } from './redact';

const ENUMS = new Set<string>([
	...DRIVE_ENUMS,
	...ACTIVITY_ENUMS,
	...PROCESS_ENUMS,
	...LOG_ENUMS,
	...DIAGNOSTIC_REASONS,
	...DIAGNOSTIC_IDENTIFIERS,
]);
const KEY = /^[a-z_]+$/;
const MODEL = /^[\x20-\x7e]{1,80}$/;

type Parent = Record<string, unknown>;

function allowedString(key: string, value: string, parent: Parent): boolean {
	if (ALIAS_LABEL.test(value) || ENUMS.has(value)) return true;
	switch (key) {
		case 'model':
			return MODEL.test(value);
		case 'catalog_spec':
			return typeof parent.model === 'string' && matchSpec(parent.model).name === value;
		case 'program_id':
			return programById(value) !== undefined;
		case 'catalog_cause':
			return guidanceById(value) !== undefined;
		case 'spinwatch_version':
		case 'spinwatch_commit':
			return true;
		default:
			return false;
	}
}

// A labelled report may hold only labels, enum values and catalog names. Returns the
// path of the first value that is none of those, so the route can refuse the report.
export function findUnlabelledValue(value: unknown, path = '$', key = '', parent: Parent = {}): string | null {
	if (typeof value === 'string') return allowedString(key, value, parent) ? null : path;
	if (Array.isArray(value)) {
		for (const [i, item] of value.entries()) {
			const found = findUnlabelledValue(item, `${path}[${i}]`, key, parent);
			if (found) return found;
		}
		return null;
	}
	if (value && typeof value === 'object') {
		for (const [k, item] of Object.entries(value)) {
			if (!KEY.test(k)) return `${path}.<key>`;
			const found = findUnlabelledValue(item, `${path}.${k}`, k, value as Parent);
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
			v === null || v === '' ? [] : [[k, typeof v === 'string' ? redactSecrets(v) : v]],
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
			legend[label] = redactSecrets(String(value).split('\0')[1] ?? '');
		} else {
			legend[label] = redactSecrets(String(value));
		}
	}
	return legend;
}
