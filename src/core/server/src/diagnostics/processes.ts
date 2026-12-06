import type { Database } from 'bun:sqlite';
import { DIAGNOSTIC_HISTORY_DAYS } from '@spinwatch/shared';
import { programById } from '../poller/attribution/knowledge/registry';
import type { DiagnosticAlias } from './aliases';

const MAX_IDENTITIES = 500;
export const PROCESS_ENUMS = ['recognized', 'stale', 'unrecognized'] as const;

type Identity = {
	id: number;
	known_cause: unknown;
	raw_process: unknown;
	command_line: unknown;
	parent_process: unknown;
	container_id: unknown;
	container_name: unknown;
	runtime: unknown;
	user_id: unknown;
	sample_path: unknown;
	container_image: unknown;
	compose_project: unknown;
	compose_service: unknown;
	cgroup_path: unknown;
};

const present = (value: unknown): boolean => typeof value === 'string' && value.length > 0;

// Only stored observations are used. Captured values are deliberately reduced
// to presence flags: even a process name, image, or executable basename may be
// a user-supplied identifier. Canonical IDs come exclusively from the registry.
export function collectDiagnosticProcesses(db: Database, alias: DiagnosticAlias, now: number) {
	const since = now - DIAGNOSTIC_HISTORY_DAYS * 86_400;
	const total = (
		db
			.prepare(`SELECT count(*) AS n FROM attribution_identities WHERE last_seen >= ? AND last_seen <= ?`)
			.get(since, now) as { n: number }
	).n;
	const rows = db
		.prepare(`
		SELECT id, known_cause, raw_process, command_line, parent_process,
		       container_id, container_name, runtime, user_id, sample_path,
		       container_image, compose_project, compose_service, cgroup_path
		FROM attribution_identities
		WHERE last_seen >= ? AND last_seen <= ?
		ORDER BY last_seen DESC, id DESC LIMIT ?
	`)
		.all(since, now, MAX_IDENTITIES) as Identity[];
	return {
		total,
		truncated: total > rows.length,
		items: rows.map(row => {
			const program = typeof row.known_cause === 'string' ? programById(row.known_cause) : undefined;
			return {
				id: alias('process', row.id),
				recognition: program ? 'recognized' : present(row.known_cause) ? 'stale' : 'unrecognized',
				program_id: program?.id ?? null,
				captured: {
					process: present(row.raw_process),
					command_line: present(row.command_line),
					parent_process: present(row.parent_process),
					container_id: present(row.container_id),
					container_name: present(row.container_name),
					runtime: present(row.runtime),
					user_id: typeof row.user_id === 'number' && Number.isFinite(row.user_id),
					sample_path: present(row.sample_path),
					container_image: present(row.container_image),
					compose_project: present(row.compose_project),
					compose_service: present(row.compose_service),
					cgroup_path: present(row.cgroup_path),
				},
			};
		}),
	};
}
