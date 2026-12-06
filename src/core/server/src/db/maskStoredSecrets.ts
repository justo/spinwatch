import type { Database } from 'bun:sqlite';
import { maskCommand, maskCommandLine } from '../secretMask';
import { identityHash } from './identities';
import { taskFingerprint } from './queries/scheduledTasks';

type IdentityRow = {
	id: number;
	raw_process: string;
	command_line: string;
	parent_process: string;
	container_id: string;
	container_name: string;
	runtime: string;
	user_id: number | null;
	cgroup_path: string;
};

// Two identities that differed only by a secret are one identity once it is masked.
function mergeIdentity(db: Database, from: number, into: number): void {
	for (const table of ['wake_attributions', 'io_sessions', 'attribution_audit'])
		db.prepare(`UPDATE ${table} SET identity_id = ? WHERE identity_id = ?`).run(into, from);
	db.prepare(
		`INSERT INTO io_rollup_hourly
       (pool, hour_start, proc_key, identity_id, process_name, active_seconds, read_count, write_count, sessions, last_at)
     SELECT pool, hour_start, 'i:' || ?1, ?1, process_name, active_seconds, read_count, write_count, sessions, last_at
       FROM io_rollup_hourly WHERE proc_key = 'i:' || ?2
     ON CONFLICT (pool, hour_start, proc_key) DO UPDATE SET
       active_seconds = active_seconds + excluded.active_seconds,
       read_count     = read_count + excluded.read_count,
       write_count    = write_count + excluded.write_count,
       sessions       = sessions + excluded.sessions,
       last_at        = MAX(last_at, excluded.last_at)`,
	).run(into, from);
	db.prepare("DELETE FROM io_rollup_hourly WHERE proc_key = 'i:' || ?").run(from);
	db.prepare(
		`UPDATE attribution_identities SET
       first_seen = MIN(first_seen, (SELECT first_seen FROM attribution_identities WHERE id = ?1)),
       last_seen  = MAX(last_seen, (SELECT last_seen FROM attribution_identities WHERE id = ?1))
     WHERE id = ?2`,
	).run(from, into);
	db.prepare('DELETE FROM attribution_identities WHERE id = ?').run(from);
}

function maskIdentities(db: Database): void {
	const rows = db
		.prepare(
			`SELECT id, raw_process, command_line, parent_process, container_id, container_name, runtime, user_id, cgroup_path
       FROM attribution_identities ORDER BY id`,
		)
		.all() as IdentityRow[];
	const holder = db.prepare('SELECT id FROM attribution_identities WHERE identity_hash = ? AND id != ?');
	const update = db.prepare('UPDATE attribution_identities SET command_line = ?, identity_hash = ? WHERE id = ?');
	for (const row of rows) {
		const commandLine = maskCommandLine(row.command_line);
		if (commandLine === row.command_line) continue;
		const hash = identityHash({
			rawProcess: row.raw_process,
			commandLine,
			parentProcess: row.parent_process,
			containerId: row.container_id,
			containerName: row.container_name,
			runtime: row.runtime,
			userId: row.user_id,
			cgroupPath: row.cgroup_path,
		});
		const existing = holder.get(hash, row.id) as { id: number } | null;
		if (existing) mergeIdentity(db, row.id, existing.id);
		else update.run(commandLine, hash, row.id);
	}
}

// Rewritten in place, fingerprint included, so no task reads as renamed.
function maskScheduledTasks(db: Database): void {
	const rows = db
		.prepare('SELECT id, name, datasets, command, threshold_days, schedule, timezone FROM scheduled_tasks')
		.all() as {
		id: number;
		name: string;
		datasets: string;
		command: string;
		threshold_days: number | null;
		schedule: string;
		timezone: string;
	}[];
	const update = db.prepare('UPDATE scheduled_tasks SET command = ?, fingerprint = ? WHERE id = ?');
	for (const row of rows) {
		const command = maskCommand(row.command);
		if (command === row.command) continue;
		const fingerprint = taskFingerprint(
			{
				name: row.name,
				datasets: JSON.parse(row.datasets),
				command,
				thresholdDays: row.threshold_days,
				schedule: JSON.parse(row.schedule),
			},
			row.timezone,
		);
		update.run(command, fingerprint, row.id);
	}
}

export function maskStoredSecrets(db: Database): void {
	maskIdentities(db);
	maskScheduledTasks(db);
}
