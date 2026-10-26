import type { Database } from 'bun:sqlite';
import type { AlertSeverity } from '@spinwatch/shared';
import { monitoredPools } from '../monitoredPools';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { systemDatasetPools } from './poolSystemDataset';
import { probeIsRecording } from './probeUnreachable';

// #77: atime=on turns a read into a metadata write. Behaviour is the verdict —
// configuration only explains a finding that read-driven wakes or sessions made.

export const EVIDENCE_WINDOW_SECONDS = 7 * 86_400;
export const MIN_READ_SHARE = 0.8;

export type AtimeFact = {
	dataset: string;
	atime: string;
	atime_source: string;
	atime_inherited_from?: string;
	relatime: string;
	relatime_source: string;
	relatime_inherited_from?: string;
};

// null when the probe has never reported (an older probe, or a 404), which is
// not the same as a report naming no dataset.
export function readAtimeFacts(raw: string | undefined): AtimeFact[] | null {
	if (raw === undefined) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!Array.isArray(parsed)) return null;
	return parsed.filter(
		(f): f is AtimeFact =>
			typeof f === 'object' &&
			f !== null &&
			typeof f.dataset === 'string' &&
			typeof f.atime === 'string' &&
			typeof f.atime_source === 'string' &&
			typeof f.relatime === 'string',
	);
}

export type AtimeObservation = AtimeFact & {
	pool: string;
	readWakes: number;
	readSessions: number;
	standsAside: boolean;
	raises: boolean;
};

export type AtimeObservations = {
	recording: boolean;
	reported: boolean;
	datasets: AtimeObservation[];
};

const poolOf = (dataset: string) => dataset.split('/')[0]!;

// Every reported dataset on a monitored pool with its evidence; evaluate raises from it.
// A pool hosting the system dataset stands aside (#225): nothing else matters there until it moves.
export function observeAtime(ctx: AlertContext, all = false): AtimeObservations {
	const recording = probeIsRecording(ctx);
	const facts = readAtimeFacts(ctx.config.dataset_atime);
	if (facts === null) return { recording, reported: false, datasets: [] };
	if (!all && !recording) return { recording, reported: true, datasets: [] };
	const monitored = monitoredPools(ctx.db);
	const systemDataset = systemDatasetPools(ctx);
	const reported = facts.filter(f => monitored.has(poolOf(f.dataset)));
	// A default install has atime off everywhere: skip a 7-day io_sessions scan per pass.
	const needsEvidence = all || reported.some(f => f.atime === 'on' && !systemDataset.has(poolOf(f.dataset)));
	const from = ctx.now - EVIDENCE_WINDOW_SECONDS;
	const wakes = needsEvidence ? readDrivenWakes(ctx.db, from) : new Map<string, number>();
	const sessions = needsEvidence ? readDominatedSessions(ctx.db, from, ctx.now) : new Map<string, number>();
	const datasets = reported.map(f => {
		const pool = poolOf(f.dataset);
		const readWakes = wakes.get(f.dataset) ?? 0;
		const readSessions = sessions.get(f.dataset) ?? 0;
		const standsAside = systemDataset.has(pool);
		const raises = recording && f.atime === 'on' && !standsAside && readWakes + readSessions > 0;
		return { ...f, pool, readWakes, readSessions, standsAside, raises };
	});
	return { recording, reported: true, datasets };
}

const readDominated = `read_count > 0 AND read_count >= ${MIN_READ_SHARE} * (read_count + write_count)`;

// Wakes whose primary cause was a file op on the dataset, mostly reads.
function readDrivenWakes(db: Database, from: number): Map<string, number> {
	const rows = db
		.prepare(`
      SELECT wa.dataset AS dataset, COUNT(DISTINCT we.id) AS n
        FROM wake_events we
        JOIN wake_attributions wa ON wa.wake_event_id = we.id AND wa.is_primary = 1
       WHERE we.woken_at >= ? AND wa.source = 'file' AND wa.dataset IS NOT NULL AND ${readDominated}
       GROUP BY wa.dataset
    `)
		.all(from) as { dataset: string; n: number }[];
	return new Map(rows.map(r => [r.dataset, r.n]));
}

function readDominatedSessions(db: Database, from: number, to: number): Map<string, number> {
	const rows = db
		.prepare(`
      SELECT dataset, COUNT(*) AS n
        FROM io_sessions
       WHERE ended_at > ? AND started_at < ? AND dataset IS NOT NULL AND ${readDominated}
       GROUP BY dataset
    `)
		.all(from, to) as { dataset: string; n: number }[];
	return new Map(rows.map(r => [r.dataset, r.n]));
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function describeEvidence(o: Pick<AtimeObservation, 'readWakes' | 'readSessions' | 'pool' | 'dataset'>): string {
	const wakes = `${plural(o.readWakes, 'wake')} of ${o.pool} began with reads on ${o.dataset}`;
	const sessions = `${plural(o.readSessions, 'IO session')} on ${o.readWakes > 0 ? 'it' : o.dataset} ${o.readSessions === 1 ? 'was' : 'were'} mostly reads`;
	if (o.readWakes > 0 && o.readSessions > 0) return `In the last 7 days, ${wakes}, and ${sessions}.`;
	return `In the last 7 days, ${o.readWakes > 0 ? wakes : sessions}.`;
}

// Where the value comes from decides which dataset the operator should change.
export function describeSource(f: AtimeFact): string {
	const fix = 'Set atime to Off';
	switch (f.atime_source) {
		case 'local':
			return `atime=on is set on ${f.dataset} itself. ${fix} in its dataset settings.`;
		case 'inherited':
			return f.atime_inherited_from
				? `atime=on is inherited from ${f.atime_inherited_from}. ${fix} there to fix every dataset that inherits it, or on ${f.dataset} alone.`
				: `atime=on is inherited from a parent dataset. ${fix} on the parent, or on ${f.dataset} alone.`;
		case 'default':
			return `Nothing sets atime here; it is on by ZFS default. ${fix} on ${f.dataset} or its pool root.`;
		case 'received':
			return `atime=on arrived with a replication stream. ${fix} on ${f.dataset} to override it locally.`;
		case 'temporary':
			return `atime=on comes from a mount option and lasts until the next mount. ${fix} on ${f.dataset} to make it stick.`;
		default:
			return `${fix} on ${f.dataset}.`;
	}
}

// relatime=on writes an access time at most once a day per file, which is far
// gentler but still a write for every file a daily scan opens.
export function describeMechanism(f: AtimeFact, pool: string): string {
	return f.relatime === 'on'
		? `relatime is on, so each file's access time is written at most once a day — but a scan that opens every file still writes once per file per day, which can wake ${pool}.`
		: `relatime is off, so every read writes an access time back: reading files keeps ${pool} awake and can wake it.`;
}

export const atimeSeverity = (f: AtimeFact): AlertSeverity => (f.relatime === 'on' ? 'info' : 'warn');

export const datasetAtimeRule: AlertRule = {
	id: 'dataset_atime',
	evaluate(ctx: AlertContext): RuleDraft[] {
		return observeAtime(ctx)
			.datasets.filter(o => o.raises)
			.map(o => ({
				key: o.dataset,
				severity: atimeSeverity(o),
				title: `atime is on for ${o.dataset}`,
				detail: `${describeEvidence(o)} ${describeMechanism(o, o.pool)} ${describeSource(o)}`,
				pool: o.pool,
				context: {
					pool: o.pool,
					dataset: o.dataset,
					atime_source: o.atime_source,
					...(o.atime_inherited_from ? { atime_inherited_from: o.atime_inherited_from } : {}),
					relatime: o.relatime,
					read_wakes: o.readWakes,
					read_sessions: o.readSessions,
				},
			}));
	},
};
