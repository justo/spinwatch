import type { Database } from 'bun:sqlite';
import type { InspectionCheck, InspectionFact } from '@spinwatch/shared';

// #77: a configuration insight, not an alert. Evidence is an extra line and never gates the finding.

export const EVIDENCE_WINDOW_SECONDS = 7 * 86_400;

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

export type AtimeDataset = AtimeFact & { pool: string; readOnlyWakes: number };
export type AtimeObservations = { reported: boolean; datasets: AtimeDataset[] };

const poolOf = (dataset: string) => dataset.split('/')[0]!;

export function observeAtime(
	db: Database,
	raw: string | undefined,
	now: number,
	monitored: Set<string>,
	systemDataset: Set<string>,
): AtimeObservations {
	const facts = readAtimeFacts(raw);
	if (facts === null) return { reported: false, datasets: [] };
	const reported = facts.filter(f => monitored.has(poolOf(f.dataset)));
	const needsEvidence = reported.some(f => f.atime === 'on' && !systemDataset.has(poolOf(f.dataset)));
	const wakes = needsEvidence ? readOnlyWakes(db, now - EVIDENCE_WINDOW_SECONDS) : new Map<string, number>();
	return {
		reported: true,
		datasets: reported.map(f => ({ ...f, pool: poolOf(f.dataset), readOnlyWakes: wakes.get(f.dataset) ?? 0 })),
	};
}

function readOnlyWakes(db: Database, from: number): Map<string, number> {
	const rows = db
		.prepare(`
      SELECT wa.dataset AS dataset, COUNT(DISTINCT we.id) AS n
        FROM wake_events we
        JOIN wake_attributions wa ON wa.wake_event_id = we.id AND wa.is_primary = 1
       WHERE we.woken_at >= ? AND wa.source = 'file' AND wa.dataset IS NOT NULL
         AND (wa.read_count > 0 OR wa.dir_count > 0) AND wa.write_count = 0
       GROUP BY wa.dataset
    `)
		.all(from) as { dataset: string; n: number }[];
	return new Map(rows.map(r => [r.dataset, r.n]));
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function names(list: string[]): string {
	if (list.length <= 3) return list.length === 1 ? list[0]! : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
	return `${list.slice(0, 2).join(', ')} and ${list.length - 2} others`;
}

// Where the value is set decides which dataset the operator changes, so datasets inheriting one value
// are one finding — and so are `default` ones: ZFS reports a never-set property as default on every dataset.
type Finding = {
	root: string;
	rootFact?: AtimeDataset;
	defaults: AtimeDataset[];
	inheriting: AtimeDataset[];
	relatime: string;
};

function group(on: AtimeDataset[]): Finding[] {
	const byKey = new Map<string, Finding>();
	for (const d of on) {
		const inherited = d.atime_source === 'inherited' && d.atime_inherited_from !== undefined;
		const byDefault = d.atime_source === 'default';
		const root = inherited ? d.atime_inherited_from! : byDefault ? '' : d.dataset;
		const key = `${root}\0${d.relatime}`;
		const f = byKey.get(key) ?? { root, defaults: [], inheriting: [], relatime: d.relatime };
		if (inherited) f.inheriting.push(d);
		else if (byDefault) f.defaults.push(d);
		else f.rootFact = d;
		byKey.set(key, f);
	}
	return [...byKey.values()];
}

function sourceWording(d: AtimeFact): string {
	switch (d.atime_source) {
		case 'local':
			return `atime is on for ${d.dataset}, set on this dataset.`;
		case 'inherited':
			return `atime is on for ${d.dataset}, inherited from a parent dataset.`;
		case 'received':
			return `atime is on for ${d.dataset}; it arrived with a replication stream.`;
		case 'temporary':
			return `atime is on for ${d.dataset} from a mount option, until the next mount.`;
		default:
			return `atime is on for ${d.dataset}.`;
	}
}

function headline(f: Finding): string {
	const children = f.inheriting.map(d => d.dataset);
	if (f.defaults.length > 0) {
		const where = f.defaults.length === 1 ? 'here' : 'on any of them';
		return `atime is on for ${names(f.defaults.map(d => d.dataset))}. Nothing sets it ${where}; it is on by ZFS default.`;
	}
	if (!f.rootFact) return `atime is on for ${names(children)}, inherited from ${f.root}.`;
	if (children.length === 0) return sourceWording(f.rootFact);
	if (f.rootFact.atime_source === 'local')
		return `atime is on for ${f.rootFact.dataset}, set on this dataset, and inherited by ${names(children)}.`;
	return `${sourceWording(f.rootFact)} ${names(children)} ${children.length === 1 ? 'inherits' : 'inherit'} it.`;
}

const MECHANISM_OFF =
	'Reading a file also records when it was read, so even a read served from cache writes to the pool and will wake it.';
const MECHANISM_RELATIME =
	"relatime is on, so each file's access time is written at most once a day. But a scan that opens every file still writes once per file per day, and can wake the pool.";

function finding(f: Finding, explain: boolean): string {
	const members = [...(f.rootFact ? [f.rootFact] : []), ...f.defaults, ...f.inheriting];
	const woken = members.filter(d => d.readOnlyWakes > 0);
	const n = woken.reduce((s, d) => s + d.readOnlyWakes, 0);
	const parts = [headline(f)];
	if (explain) parts.push(f.relatime === 'on' ? MECHANISM_RELATIME : MECHANISM_OFF);
	if (n > 0)
		parts.push(`${plural(n, 'wake')} in the last 7 days began with reads only on ${names(woken.map(d => d.dataset))}.`);
	return parts.join(' ');
}

function sourceFact(d: AtimeFact): string {
	if (d.atime_source === 'inherited') return `on, inherited from ${d.atime_inherited_from ?? 'a parent'}`;
	return `on, ${d.atime_source === 'local' ? 'set here' : d.atime_source}`;
}

export function atimeCheck(obs: AtimeObservations, pool: string, systemDataset: Set<string>): InspectionCheck {
	const base = {
		id: 'atime',
		input: 'atime',
		issues: [77],
		status: 'shipped' as const,
		facts: [] as InspectionFact[],
		alerts: [],
	};
	if (!obs.reported)
		return { ...base, verdict: 'unknown', summary: 'The probe has not reported atime, so it is not known.' };
	const datasets = obs.datasets.filter(d => d.pool === pool);
	const on = datasets.filter(d => d.atime === 'on');
	if (datasets.length === 0)
		return { ...base, verdict: 'none', summary: 'No mounted dataset on this pool was reported.' };
	if (on.length === 0)
		return {
			...base,
			verdict: 'ok',
			summary:
				datasets.length === 1
					? `atime is off on ${datasets[0]!.dataset}.`
					: `atime is off on all ${datasets.length} mounted datasets.`,
		};
	if (systemDataset.has(pool))
		return {
			...base,
			verdict: 'info',
			summary: 'This pool hosts the system dataset, so atime is not assessed until that moves.',
		};

	const findings = group(on).sort((a, b) => (a.relatime === 'on' ? 1 : 0) - (b.relatime === 'on' ? 1 : 0));
	const explained = new Set<string>();
	const sentences = findings.map(f => {
		const explain = !explained.has(f.relatime);
		explained.add(f.relatime);
		return finding(f, explain);
	});
	return {
		...base,
		verdict: findings.some(f => f.relatime !== 'on') ? 'flag' : 'info',
		summary: `${sentences.join(' ')} TrueNAS creates pools with atime off.`,
		...(findings.some(f => f.relatime !== 'on')
			? { remedy: { text: 'Turn atime off where it is set (Datasets → Edit → Advanced Options → Enable Atime).' } }
			: {}),
		facts: on.map(d => ({
			label: d.dataset,
			value: `${sourceFact(d)} · relatime ${d.relatime} · ${plural(d.readOnlyWakes, 'read-only wake')} in 7d`,
		})),
	};
}
