import type { Database } from 'bun:sqlite';

// Middleware jobs that can touch a pool, as the probe's GET /platform/jobs
// reports them (#237). See the row in src/core/server/CLAUDE.md.

export type JobInitiator = { type: string; username: string | null };

export type MiddlewareJob = {
	jobId: number;
	method: string;
	kind: string;
	pool: string | null;
	taskId: number | null;
	description: string;
	state: string;
	startedAt: number; // epoch seconds
	finishedAt: number | null;
	initiator: JobInitiator | null;
};

const seconds = (v: unknown): number | null => {
	if (typeof v !== 'string' || v === '') return null;
	const ms = Date.parse(v);
	return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};

// The probe ships on its own release cycle, so this validates rather than casts.
export function readJobs(raw: unknown): MiddlewareJob[] {
	if (!raw || typeof raw !== 'object') return [];
	const list = (raw as Record<string, unknown>).jobs;
	if (!Array.isArray(list)) return [];
	return list.flatMap((entry): MiddlewareJob[] => {
		if (!entry || typeof entry !== 'object') return [];
		const j = entry as Record<string, unknown>;
		const startedAt = seconds(j.started_at);
		if (typeof j.id !== 'number' || typeof j.method !== 'string' || typeof j.kind !== 'string' || startedAt === null) {
			return [];
		}
		const who = j.initiator && typeof j.initiator === 'object' ? (j.initiator as Record<string, unknown>) : null;
		return [
			{
				jobId: j.id,
				method: j.method,
				kind: j.kind,
				pool: typeof j.pool === 'string' && j.pool !== '' ? j.pool : null,
				taskId: typeof j.task_id === 'number' ? j.task_id : null,
				description: typeof j.description === 'string' ? j.description : '',
				state: typeof j.state === 'string' ? j.state : '',
				startedAt,
				finishedAt: seconds(j.finished_at),
				initiator:
					who && typeof who.type === 'string' && who.type !== ''
						? { type: who.type, username: typeof who.username === 'string' && who.username ? who.username : null }
						: null,
			},
		];
	});
}

// A job is keyed by (job id, start): middleware's ids restart with it. A known
// initiator is never overwritten by a later null — middleware drops credentials
// when the caller's session closes.
export function upsertJobs(db: Database, jobs: MiddlewareJob[]): void {
	if (jobs.length === 0) return;
	const upsert = db.prepare(
		`INSERT INTO middleware_jobs
         (job_id, method, kind, pool, task_id, description, state, started_at, finished_at, initiator_type, initiator_user)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(job_id, started_at) DO UPDATE SET
         description    = CASE WHEN excluded.description != '' THEN excluded.description ELSE description END,
         state          = excluded.state,
         finished_at    = COALESCE(excluded.finished_at, finished_at),
         initiator_type = COALESCE(initiator_type, excluded.initiator_type),
         initiator_user = CASE WHEN initiator_type IS NULL THEN excluded.initiator_user ELSE initiator_user END`,
	);
	db.transaction(() => {
		for (const j of jobs) {
			upsert.run(
				j.jobId,
				j.method,
				j.kind,
				j.pool,
				j.taskId,
				j.description,
				j.state,
				j.startedAt,
				j.finishedAt,
				j.initiator?.type ?? null,
				j.initiator?.username ?? null,
			);
		}
	})();
}

// Enrichment, not a log: older jobs cannot name anything a reader still scrolls to.
export const JOB_RETENTION_SECONDS = 90 * 24 * 3600;

export function pruneJobs(db: Database, nowUnix: number): void {
	db.prepare('DELETE FROM middleware_jobs WHERE started_at < ?').run(nowUnix - JOB_RETENTION_SECONDS);
}

type Row = {
	job_id: number;
	method: string;
	kind: string;
	pool: string | null;
	task_id: number | null;
	description: string;
	state: string;
	started_at: number;
	finished_at: number | null;
	initiator_type: string | null;
	initiator_user: string | null;
};

// Jobs that could have been running at any point in [from, to].
export function loadJobs(db: Database, from: number, to: number): MiddlewareJob[] {
	const rows = db
		.prepare(
			`SELECT job_id, method, kind, pool, task_id, description, state, started_at, finished_at,
              initiator_type, initiator_user
         FROM middleware_jobs
        WHERE started_at <= ? AND (finished_at IS NULL OR finished_at >= ?)
        ORDER BY started_at ASC`,
		)
		.all(to, from) as Row[];
	return rows.map(r => ({
		jobId: r.job_id,
		method: r.method,
		kind: r.kind,
		pool: r.pool,
		taskId: r.task_id,
		description: r.description,
		state: r.state,
		startedAt: r.started_at,
		finishedAt: r.finished_at,
		initiator: r.initiator_type ? { type: r.initiator_type, username: r.initiator_user } : null,
	}));
}
