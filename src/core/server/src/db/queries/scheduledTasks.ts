import type { Database } from 'bun:sqlite';
import type { CronSchedule } from '../../schedules/cron';
import { maskCommand } from '../../secretMask';

// TrueNAS' scheduled-task registry (#236), time-bounded like dataset_attachments
// so a wake keeps the name its task had at the time. See the row in
// src/core/server/AGENTS.md.

export type ScheduledTaskKind = 'scrub' | 'snapshot' | 'cloudsync' | 'cloud_backup' | 'rsync' | 'replication' | 'cron';

const KINDS: ReadonlySet<string> = new Set([
	'scrub',
	'snapshot',
	'cloudsync',
	'cloud_backup',
	'rsync',
	'replication',
	'cron',
]);

export type RegistryTask = {
	kind: ScheduledTaskKind;
	taskId: number;
	name: string;
	datasets: string[];
	command: string;
	thresholdDays: number | null;
	schedule: CronSchedule;
};

export type TaskRegistry = { timezone: string; covered: ScheduledTaskKind[]; tasks: RegistryTask[] };

export type StoredTask = RegistryTask & {
	pool: string;
	timezone: string;
	firstSeenAt: number;
	retiredAt: number | null;
};

const str = (v: unknown) => (typeof v === 'string' ? v : '');

// A missing field is unreadable, not '*': widening it would fire every minute.
function readSchedule(raw: unknown): CronSchedule | null {
	if (!raw || typeof raw !== 'object') return null;
	const s = raw as Record<string, unknown>;
	const schedule: CronSchedule = {
		minute: str(s.minute),
		hour: str(s.hour),
		dom: str(s.dom),
		month: str(s.month),
		dow: str(s.dow),
	};
	if (!schedule.minute || !schedule.hour || !schedule.dom || !schedule.month || !schedule.dow) return null;
	if (str(s.begin)) schedule.begin = str(s.begin);
	if (str(s.end)) schedule.end = str(s.end);
	return schedule;
}

// The probe ships on its own release cycle, so this validates rather than casts.
// Null means the payload cannot be trusted at all, which must not retire anything.
export function readRegistry(raw: unknown): TaskRegistry | null {
	if (!raw || typeof raw !== 'object') return null;
	const p = raw as Record<string, unknown>;
	if (typeof p.timezone !== 'string' || p.timezone === '') return null;
	const covered = Array.isArray(p.covered)
		? p.covered.filter((k): k is ScheduledTaskKind => typeof k === 'string' && KINDS.has(k))
		: [];
	const tasks = (Array.isArray(p.tasks) ? p.tasks : []).flatMap((entry): RegistryTask[] => {
		if (!entry || typeof entry !== 'object') return [];
		const t = entry as Record<string, unknown>;
		const schedule = readSchedule(t.schedule);
		if (typeof t.kind !== 'string' || !KINDS.has(t.kind) || typeof t.id !== 'number' || !schedule) return [];
		const datasets = Array.isArray(t.datasets)
			? t.datasets.filter((d): d is string => typeof d === 'string' && d !== '')
			: [];
		return [
			{
				kind: t.kind as ScheduledTaskKind,
				taskId: t.id,
				name: str(t.name).trim(),
				datasets,
				command: maskCommand(str(t.command)),
				thresholdDays: typeof t.threshold_days === 'number' ? t.threshold_days : null,
				schedule,
			},
		];
	});
	return { timezone: p.timezone, covered, tasks };
}

// Everything a match is read from, so a rename or a schedule edit closes the old
// row rather than rewriting what past wakes were matched against.
export function taskFingerprint(
	task: Pick<RegistryTask, 'name' | 'datasets' | 'command' | 'thresholdDays' | 'schedule'>,
	timezone: string,
): string {
	return JSON.stringify([task.name, task.datasets, task.command, task.thresholdDays, task.schedule, timezone]);
}

export function reconcileScheduledTasks(db: Database, registry: TaskRegistry, nowUnix: number): void {
	const covered = new Set<string>(registry.covered);
	const seen = new Set<string>();
	const touch = db.prepare(
		`UPDATE scheduled_tasks SET last_seen_at = ?
       WHERE kind = ? AND task_id = ? AND fingerprint = ? AND retired_at IS NULL`,
	);
	const insert = db.prepare(
		`INSERT INTO scheduled_tasks
         (kind, task_id, name, pool, datasets, command, threshold_days, schedule, timezone, fingerprint,
          first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);

	db.transaction(() => {
		for (const task of registry.tasks) {
			if (!covered.has(task.kind)) continue;
			const fp = taskFingerprint(task, registry.timezone);
			seen.add([task.kind, task.taskId, fp].join('\x1f'));
			if (touch.run(nowUnix, task.kind, task.taskId, fp).changes > 0) continue;
			insert.run(
				task.kind,
				task.taskId,
				task.name,
				task.datasets[0]?.split('/')[0] ?? '',
				JSON.stringify(task.datasets),
				task.command,
				task.thresholdDays,
				JSON.stringify(task.schedule),
				registry.timezone,
				fp,
				nowUnix,
				nowUnix,
			);
		}

		const open = db
			.prepare('SELECT id, kind, task_id, fingerprint FROM scheduled_tasks WHERE retired_at IS NULL')
			.all() as { id: number; kind: string; task_id: number; fingerprint: string }[];
		const retire = db.prepare('UPDATE scheduled_tasks SET retired_at = ? WHERE id = ?');
		for (const row of open) {
			if (!covered.has(row.kind)) continue;
			if (seen.has([row.kind, row.task_id, row.fingerprint].join('\x1f'))) continue;
			retire.run(nowUnix, row.id);
		}
	})();
}

// A probe that structurally cannot report: rows nothing can re-confirm must not
// keep naming wakes. Retired, not deleted, so past matches still resolve.
export function retireAllScheduledTasks(db: Database, nowUnix: number): void {
	db.prepare('UPDATE scheduled_tasks SET retired_at = ? WHERE retired_at IS NULL').run(nowUnix);
}

type Row = {
	kind: ScheduledTaskKind;
	task_id: number;
	name: string;
	pool: string;
	datasets: string;
	command: string;
	threshold_days: number | null;
	schedule: string;
	timezone: string;
	first_seen_at: number;
	retired_at: number | null;
};

function parseJson<T>(text: string, fallback: T): T {
	try {
		return JSON.parse(text) as T;
	} catch {
		return fallback;
	}
}

// Every task still configured at or after `from`. A task first seen after an
// activity still counts for it: the registry is only read from install onward,
// and a scrub schedule is usually older than SpinWatch.
export function loadScheduledTasks(db: Database, from: number): StoredTask[] {
	const rows = db
		.prepare(
			`SELECT kind, task_id, name, pool, datasets, command, threshold_days, schedule, timezone,
              first_seen_at, retired_at
         FROM scheduled_tasks
        WHERE retired_at IS NULL OR retired_at >= ?
        ORDER BY first_seen_at ASC`,
		)
		.all(from) as Row[];
	return rows.flatMap(r => {
		const schedule = readSchedule(parseJson(r.schedule, null));
		if (!schedule) return [];
		return [
			{
				kind: r.kind,
				taskId: r.task_id,
				name: r.name,
				pool: r.pool,
				datasets: parseJson<string[]>(r.datasets, []),
				command: r.command,
				thresholdDays: r.threshold_days,
				schedule,
				timezone: r.timezone,
				firstSeenAt: r.first_seen_at,
				retiredAt: r.retired_at,
			},
		];
	});
}
