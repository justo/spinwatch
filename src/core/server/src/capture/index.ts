import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { scanZevents, summariseScan, type ZeventScan, type ZeventSummary } from './zevents';
import { parseProgressLog, type ProgressSample } from './progress';

export * from './zevents';
export * from './progress';

// Read model for `tools/replace-capture/capture.sh` — see the Key files table
// in src/core/server/CLAUDE.md. Strictly read-only: the shared directory is the
// single source of truth, so a capture and the app can each outlive the other.

const HEARTBEAT_STALE_SECONDS = 60;

// One accumulator per log, held across requests. The sidebar polls /capture on
// every page and the capture page every 10s, so without this each poll re-read
// the whole follower log — O(size) per poll on a file that grows all run.
// Keyed by path, so a new run starts clean; scanZevents restarts on truncation.
const zeventScans = new Map<string, ZeventScan>();

async function zeventSummary(path: string): Promise<ZeventSummary> {
	const scan = await scanZevents(path, zeventScans.get(path));
	zeventScans.set(path, scan);
	if (zeventScans.size > 4) for (const key of [...zeventScans.keys()].slice(0, -4)) zeventScans.delete(key);
	return summariseScan(scan);
}

export type CaptureStage = {
	seq: number;
	name: string;
	at: number;
	note: string;
	files: string[];
	errors: string[];
	bytes: number;
};

export type CaptureRun = {
	run_id: string;
	started_at: number;
	host: string;
	pool: string;
	note: string;
	/** running: heartbeat is fresh. stale: the script or its host went away
	 *  without stopping. stopped: it was stopped cleanly. */
	state: 'running' | 'stale' | 'stopped';
	updated_at: number | null;
	stopped_at: number | null;
	follower_alive: boolean;
	/** How full the kernel's bounded zevent ring was at the last heartbeat.
	 *  used === limit means the follower fell behind and events were lost —
	 *  the failure mode that gates replacing the zpool status poller (#227). */
	ring_used: number;
	ring_limit: number;
	/** When the run was reattached after an interruption (a cold swap's reboot).
	 *  Each entry marks a gap in zevents.log that nothing captured. */
	resumed_at: number[];
	/** Resilver/scrub progress, sampled from `zpool status` on a timer. */
	progress: ProgressSample[];
	zevents: ZeventSummary;
	stages: CaptureStage[];
};

export type CaptureStatus = { configured: boolean; dir: string | null; run: CaptureRun | null };

export function captureDir(): string {
	return process.env.CAPTURE_DIR ?? '/data/capture';
}

function readJson<T>(path: string): T | null {
	try {
		return JSON.parse(readFileSync(path, 'utf-8')) as T;
	} catch {
		return null;
	}
}

function dirBytes(dir: string): number {
	let total = 0;
	try {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.isFile()) total += statSync(join(dir, entry.name)).size;
		}
	} catch {
		/* a stage being written as we read it */
	}
	return total;
}

// Newest run wins, by lexical sort — run dir names are timestamps. Deliberately
// not the `current` marker, which `stop` deletes: a finished run must stay
// readable, since reviewing what it caught is most of the point.
export function latestRunDir(dir: string): string | null {
	try {
		const runs = readdirSync(dir, { withFileTypes: true })
			.filter(e => e.isDirectory() && e.name.startsWith('run-'))
			.map(e => e.name)
			.sort();
		const newest = runs.at(-1);
		return newest ? join(dir, newest) : null;
	} catch {
		return null;
	}
}

// The kernel ring does not survive a reboot, so a resumed run has a hole in it.
// Reporting the resume points is what stops that hole reading as a quiet pool.
function readResumes(runDir: string): number[] {
	try {
		return readFileSync(join(runDir, 'resumes'), 'utf-8')
			.split('\n')
			.map(line => parseInt(line.trim(), 10))
			.filter(n => Number.isFinite(n) && n > 0);
	} catch {
		return [];
	}
}

function readProgress(runDir: string): ProgressSample[] {
	try {
		return parseProgressLog(readFileSync(join(runDir, 'progress.log'), 'utf-8'));
	} catch {
		return [];
	}
}

function readStages(runDir: string): CaptureStage[] {
	const stagesDir = join(runDir, 'stages');
	let names: string[];
	try {
		names = readdirSync(stagesDir, { withFileTypes: true })
			.filter(e => e.isDirectory())
			.map(e => e.name);
	} catch {
		return [];
	}

	const stages: CaptureStage[] = [];
	for (const name of names) {
		const path = join(stagesDir, name);
		const manifest = readJson<Partial<CaptureStage>>(join(path, 'stage.json'));
		// A stage directory with no manifest is one caught mid-write. Report it
		// with what the name carries rather than dropping it — a stage silently
		// missing from the list is worse than one showing zero files.
		stages.push({
			seq: manifest?.seq ?? (parseInt(name, 10) || 0),
			name: manifest?.name ?? name.replace(/^\d+-/, ''),
			at: manifest?.at ?? 0,
			note: manifest?.note ?? '',
			files: manifest?.files ?? [],
			errors: manifest?.errors ?? [],
			bytes: dirBytes(path),
		});
	}
	return stages.sort((a, b) => a.seq - b.seq);
}

type StatusFile = {
	updated_at?: number;
	follower_alive?: boolean;
	ring_used?: number;
	ring_limit?: number;
	stopped_at?: number | null;
};

export async function readCapture(dir = captureDir(), now = Math.floor(Date.now() / 1000)): Promise<CaptureStatus> {
	const runDir = latestRunDir(dir);
	if (!runDir) return { configured: false, dir, run: null };

	const run = readJson<Partial<CaptureRun>>(join(runDir, 'run.json'));
	const status = readJson<StatusFile>(join(runDir, 'status.json'));
	const stoppedAt = status?.stopped_at ?? null;
	const updatedAt = status?.updated_at ?? null;

	let state: CaptureRun['state'] = 'stopped';
	if (stoppedAt === null) {
		state = updatedAt !== null && now - updatedAt <= HEARTBEAT_STALE_SECONDS ? 'running' : 'stale';
	}

	return {
		configured: true,
		dir,
		run: {
			run_id: run?.run_id ?? runDir.split('/').pop() ?? 'unknown',
			started_at: run?.started_at ?? 0,
			host: run?.host ?? '',
			pool: run?.pool ?? '',
			note: run?.note ?? '',
			state,
			updated_at: updatedAt,
			stopped_at: stoppedAt,
			// The flag is a reading taken *at* the last heartbeat, so only a running
			// capture can state it as current fact — otherwise a dead capture
			// claims a live reader on evidence however old the heartbeat is.
			follower_alive: state === 'running' && (status?.follower_alive ?? false),
			ring_used: status?.ring_used ?? 0,
			ring_limit: status?.ring_limit ?? 0,
			resumed_at: readResumes(runDir),
			progress: readProgress(runDir),
			zevents: await zeventSummary(join(runDir, 'zevents.log')),
			stages: readStages(runDir),
		},
	};
}
