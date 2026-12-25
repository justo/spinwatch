import { compileCron, describeCron, firedBefore, localTime, type CompiledCron, type LocalTime } from './cron';
import type { MiddlewareJob } from '../db/queries/middlewareJobs';
import type { StoredTask } from '../db/queries/scheduledTasks';
import { SMART_TEST_PROCESS, smartTestType } from './smartTest';

// Matches observed activity to the scheduled task that started it (#236). See
// the row in src/core/server/AGENTS.md.

// Every kind's first process started 0–3 s after its cron minute on both rigs (#323);
// the rest is margin for a spin-up and a slow remote's listing before local reads.
export const MATCH_LAG_SECONDS = 300;

// The comm each kind runs under, sampled on both rigs: zettarepl's `zfs send`/`recv`,
// rsync's client and server, cloud sync's rclone, cloud backup's restic (#323).
const PROCESSES: Record<string, readonly string[]> = {
	snapshot: ['middlewared', 'zettarepl'],
	replication: ['middlewared', 'zettarepl', 'zfs'],
	rsync: ['rsync'],
	cloudsync: ['rclone'],
	cloud_backup: ['restic'],
};

// The probe's own snapshot zevents (causes/snapshot.ts), retention prune included.
const SNAPSHOT_CAUSES = new Set(['zfs snapshot', 'zfs snapshot destroy']);

export type Activity = {
	startedAt: number; // epoch seconds
	identityId?: number | null;
	pool: string;
	dataset: string | null;
	process: string | null;
	rawProcess: string | null;
	source: string; // activity | disk_read | txg_writer | txg_candidate | zfs | txg | journal | maintenance
	operation?: string; // maintenance kind, for source 'maintenance'
};

export type ScheduledMatchDTO = {
	kind: string;
	task_id: number;
	name: string;
	schedule: string;
	fired_at: number;
	running?: true;
};

const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1).toLowerCase();

function processNames(a: Activity): string[] {
	return [a.process, a.rawProcess].filter((p): p is string => !!p).map(p => p.toLowerCase());
}

// Equal, or one contains the other: a task on tank/shared touches tank/shared/x,
// and a session resolved only to tank may still be that task's.
function datasetsRelated(a: string, b: string): boolean {
	return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

function onTaskData(task: StoredTask, a: Activity): boolean {
	// A local replication can read several pools and write yet another.
	if (task.kind === 'replication' && task.datasets.length) {
		return (
			!!a.pool &&
			task.datasets.some(
				d => (d === a.pool || d.startsWith(a.pool + '/')) && (!a.dataset || datasetsRelated(d, a.dataset)),
			)
		);
	}
	if (task.pool === '' || task.pool !== a.pool) return false;
	if (!a.dataset || task.datasets.length === 0) return true;
	return task.datasets.some(d => datasetsRelated(d, a.dataset!));
}

const INTERPRETERS = new Set([
	'sh',
	'bash',
	'dash',
	'zsh',
	'env',
	'sudo',
	'nice',
	'ionice',
	'python',
	'python3',
	'perl',
]);

// The programs a cron command runs: the first word of each shell segment, plus
// the script an interpreter is handed. Never its other arguments.
function commandProcesses(command: string): Set<string> {
	const programs = new Set<string>();
	for (const segment of command.split(/&&|\|\||[;|&]/)) {
		const words = segment
			.trim()
			.split(/\s+/)
			.map(w => w.replace(/^['"(]+|['")]+$/g, ''))
			.filter(w => w && !/^\w+=/.test(w));
		for (const word of words) {
			if (word.startsWith('-')) continue;
			const name = basename(word);
			programs.add(name);
			if (!INTERPRETERS.has(name)) break;
		}
	}
	return programs;
}

// Pools a cron command names by path. When it names any, activity elsewhere is
// not that job's.
export function commandPools(command: string): Set<string> {
	return new Set([...command.matchAll(/\/mnt\/([^/\s'"]+)/g)].map(m => m[1]!));
}

export function kindFits(task: StoredTask, a: Activity): boolean {
	const names = processNames(a);
	switch (task.kind) {
		case 'scrub':
			return (
				task.pool === a.pool &&
				((a.source === 'maintenance' && a.operation === 'scrub') || (a.source === 'zfs' && names.includes('zfs scrub')))
			);
		case 'snapshot':
		case 'replication':
			return (
				onTaskData(task, a) &&
				(a.source === 'txg' ||
					names.some(n => PROCESSES[task.kind]!.includes(n)) ||
					(task.kind === 'snapshot' && a.source === 'zfs' && names.some(n => SNAPSHOT_CAUSES.has(n))))
			);
		case 'rsync':
		case 'cloudsync':
		case 'cloud_backup':
			return onTaskData(task, a) && names.some(n => PROCESSES[task.kind]!.includes(n));
		case 'cron': {
			const pools = commandPools(task.command);
			if (pools.size > 0 && !pools.has(a.pool)) return false;
			if (a.process === SMART_TEST_PROCESS) {
				const type = smartTestType(a.rawProcess);
				return type !== null && smartTestType(task.command) === type;
			}
			const invoked = commandProcesses(task.command);
			return names.some(n => invoked.has(n));
		}
		default:
			return false;
	}
}

const KIND_LABEL: Record<string, string> = {
	scrub: 'Scrub',
	snapshot: 'Snapshots',
	cloudsync: 'Cloud sync',
	cloud_backup: 'Cloud backup',
	rsync: 'Rsync',
	replication: 'Replication',
	cron: 'Cron job',
};

export function displayName(task: StoredTask): string {
	if (task.name) return task.name;
	if (task.kind === 'cron') return task.command.length > 60 ? task.command.slice(0, 57) + '…' : task.command;
	const target = task.kind === 'scrub' ? task.pool : (task.datasets[0] ?? task.pool);
	return target ? `${KIND_LABEL[task.kind]} of ${target}` : (KIND_LABEL[task.kind] ?? task.kind);
}

export function displaySchedule(task: StoredTask): string {
	const when = describeCron(task.schedule);
	return task.kind === 'scrub' && task.thresholdDays !== null ? `${when}, threshold ${task.thresholdDays} days` : when;
}

type CompiledTask = { task: StoredTask; cron: CompiledCron };

// Built once per request over the tasks loaded for its window. A week of activity repeats
// the same few processes and minutes thousands of times, so both lookups are kept.
export class ScheduleMatcher {
	private readonly compiled: CompiledTask[];
	private readonly fitting = new Map<string, CompiledTask[]>();
	private readonly localTimes = new Map<string, Map<number, LocalTime | null>>();

	constructor(tasks: StoredTask[]) {
		this.compiled = tasks.flatMap(task => {
			const cron = compileCron(task.schedule);
			return cron ? [{ task, cron }] : [];
		});
	}

	get empty(): boolean {
		return this.compiled.length === 0;
	}

	private readonly localTimeAt = (minute: number, timezone: string): LocalTime | null => {
		let zone = this.localTimes.get(timezone);
		if (!zone) this.localTimes.set(timezone, (zone = new Map()));
		let local = zone.get(minute);
		if (local === undefined) zone.set(minute, (local = localTime(minute, timezone)));
		return local;
	};

	private fits(a: Activity): CompiledTask[] {
		const key = JSON.stringify([a.pool, a.dataset, a.process, a.rawProcess, a.source, a.operation]);
		let tasks = this.fitting.get(key);
		if (!tasks) this.fitting.set(key, (tasks = this.compiled.filter(({ task }) => kindFits(task, a))));
		return tasks;
	}

	// A task retired before the activity started cannot have started it. Of the
	// rest, the version that was current at the time wins over a later rename.
	match(a: Activity, runningReplication?: MiddlewareJob): ScheduledMatchDTO | null {
		let best: { task: StoredTask; firedAt: number } | null = null;
		for (const { task, cron } of runningReplication === undefined ? this.fits(a) : this.compiled) {
			if (task.retiredAt !== null && task.retiredAt < a.startedAt) continue;
			if (
				runningReplication !== undefined &&
				(task.kind !== 'replication' ||
					task.taskId !== runningReplication.taskId ||
					task.firstSeenAt > runningReplication.startedAt)
			)
				continue;
			const firedAt = firedBefore(cron, task.timezone, a.startedAt, MATCH_LAG_SECONDS, this.localTimeAt);
			// An unfinished job from an earlier schedule cannot confirm a later one.
			if (firedAt === null || (runningReplication && runningReplication.startedAt < firedAt)) continue;
			if (!best || preferred({ task, firedAt }, best, a.startedAt)) best = { task, firedAt };
		}
		if (!best) return null;
		return {
			kind: best.task.kind,
			task_id: best.task.taskId,
			name: displayName(best.task),
			schedule: displaySchedule(best.task),
			fired_at: best.firedAt,
			...(runningReplication !== undefined && { running: true as const }),
		};
	}
}

// Snapshot and replication accept the broadest evidence (any txg flush), so a
// task that names the exact program wins a tie with them.
const SPECIFICITY: Record<string, number> = { snapshot: 0, replication: 1 };

type Candidate = { task: StoredTask; firedAt: number };

function preferred(candidate: Candidate, current: Candidate, at: number): boolean {
	const a = candidate.task;
	const b = current.task;
	if (a.kind === b.kind && a.taskId === b.taskId) {
		const aCurrent = a.firstSeenAt <= at;
		const bCurrent = b.firstSeenAt <= at;
		if (aCurrent !== bCurrent) return aCurrent;
		return aCurrent ? a.firstSeenAt > b.firstSeenAt : a.firstSeenAt < b.firstSeenAt;
	}
	if (candidate.firedAt !== current.firedAt) return candidate.firedAt > current.firedAt;
	return (SPECIFICITY[a.kind] ?? 2) > (SPECIFICITY[b.kind] ?? 2);
}
