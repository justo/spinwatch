import type { Database } from 'bun:sqlite';
import type { InspectionCheck, InspectionFact } from '@spinwatch/shared';
import { LIKELY_WRITER_LOOKBACK_MS } from '../poller/attribution/ebpf';
import { SMART_TEST_PROCESS } from '../schedules/smartTest';

// #77: a configuration insight, not an alert. relatime softens it to info until a wake is counted (#711).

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

export type AtimeDataset = AtimeFact & { pool: string };
type DatasetWakes = { pool: string; dataset: string; n: number };
export type AtimeObservations = { reported: boolean; datasets: AtimeDataset[]; wakes: DatasetWakes[] };

const poolOf = (dataset: string) => dataset.split('/')[0]!;

export function observeAtime(
	db: Database,
	raw: string | undefined,
	now: number,
	monitored: Set<string>,
): AtimeObservations {
	const facts = readAtimeFacts(raw);
	if (facts === null) return { reported: false, datasets: [], wakes: [] };
	const reported = facts.filter(f => monitored.has(poolOf(f.dataset)));
	return {
		reported: true,
		datasets: reported.map(f => ({ ...f, pool: poolOf(f.dataset) })),
		wakes: accessTimeWakes(db, now - EVIDENCE_WINDOW_SECONDS),
	};
}

// UNVALIDATED(#649): a cached read with sync=always may write even with atime off and be counted here.
// Search sessions newest first to avoid walking a writer's entire history for each wake.
function accessTimeWakes(db: Database, from: number): DatasetWakes[] {
	return db
		.prepare(`
      WITH wakes AS MATERIALIZED (
        SELECT we.id AS id, we.pool AS pool, wa.dataset AS dataset, we.woken_at AS woken_at, wa.first_event_at AS wrote_at
          FROM wake_events we
          JOIN wake_attributions wa ON wa.wake_event_id = we.id AND wa.is_primary = 1
         WHERE we.woken_at >= ?1 AND wa.source = 'txg_writer' AND wa.dataset IS NOT NULL
           AND (SELECT 1 FROM io_sessions s
                 WHERE s.capture_kind <> 'ebpf_io' AND s.identity_id = wa.identity_id AND s.pool = we.pool
                   AND s.started_at <= wa.last_event_at AND s.ended_at >= wa.first_event_at
                 ORDER BY s.started_at DESC LIMIT 1) IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM wake_event_disks d WHERE d.wake_event_id = we.id
                              AND (d.io_sampled = 0 OR d.io_reset = 1 OR d.io_reads > 0 OR d.io_sectors_read > 0))
           AND NOT EXISTS (SELECT 1 FROM wake_attributions x
                            WHERE x.wake_event_id = we.id
                              AND (x.source NOT IN ('txg_writer', 'txg', 'journal') OR x.process_name = ?3))
           AND NOT EXISTS (SELECT 1 FROM capture_loss_spans l
                            WHERE l.pool = we.pool AND l.stream = 'activity'
                              AND l.started_at <= we.woken_at AND l.last_at >= wa.first_event_at - ?2)
      ), timeline AS (
        SELECT id, pool, dataset, wrote_at, MAX(call_at) OVER (PARTITION BY pool ORDER BY at) AS last_call_at
          FROM (SELECT id, pool, dataset, wrote_at, woken_at AS at, NULL AS call_at FROM wakes
                UNION ALL
                SELECT NULL, s.pool, NULL, NULL, s.started_at, s.ended_at FROM io_sessions s
                 WHERE s.capture_kind <> 'ebpf_io' AND s.write_count > 0 AND s.pool IN (SELECT pool FROM wakes))
      )
      SELECT pool, dataset, COUNT(*) AS n FROM timeline
       WHERE id IS NOT NULL AND (last_call_at IS NULL OR last_call_at < wrote_at - ?2)
       GROUP BY pool, dataset
       ORDER BY n DESC, dataset
    `)
		.all(from, LIKELY_WRITER_LOOKBACK_MS / 1_000, SMART_TEST_PROCESS) as DatasetWakes[];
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

function setOn(d: AtimeDataset): string {
	return d.atime_source === 'inherited' && d.atime_inherited_from !== undefined ? d.atime_inherited_from : d.dataset;
}

function group(on: AtimeDataset[]): Finding[] {
	const byKey = new Map<string, Finding>();
	for (const d of on) {
		const inherited = d.atime_source === 'inherited' && d.atime_inherited_from !== undefined;
		const byDefault = d.atime_source === 'default';
		const root = byDefault ? '' : setOn(d);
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
	"relatime is on, so an unchanged file's access time is written at most once a day. But each file counts separately, so reading different files can still wake the pool several times a day.";

function finding(f: Finding, explain: boolean): string {
	const parts = [headline(f)];
	if (explain) parts.push(f.relatime === 'on' ? MECHANISM_RELATIME : MECHANISM_OFF);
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
		facts: [] as InspectionFact[],
		alerts: [],
	};
	if (!obs.reported)
		return { ...base, verdict: 'unknown', summary: 'The probe has not reported atime, so it is not known.' };
	const datasets = obs.datasets.filter(d => d.pool === pool);
	const wakes = obs.wakes.filter(w => w.pool === pool);
	const total = wakes.reduce((sum, w) => sum + w.n, 0);
	const evidence =
		total > 0
			? `${plural(total, 'wake')} of ${pool} in the last 7 days followed access-time updates in ${names(wakes.map(w => w.dataset))}`
			: null;
	const wakeFacts = wakes.map(w => ({ label: `Access-time wakes in 7d, ${w.dataset}`, value: String(w.n) }));
	const on = datasets.filter(d => d.atime === 'on');
	// The probe leaves out a pool it has not read, which looks the same here as one with nothing mounted.
	if (datasets.length === 0)
		return {
			...base,
			verdict: 'unknown',
			summary:
				'Not read yet. SpinWatch only checks this while it sees every hard drive in the pool awake, to avoid waking one.',
		};
	if (on.length === 0) {
		const off =
			datasets.length === 1
				? `atime is off on ${datasets[0]!.dataset}.`
				: `atime is off on all ${datasets.length} mounted datasets.`;
		return {
			...base,
			verdict: 'ok',
			summary: evidence ? `${off} ${evidence}.` : off,
			facts: wakeFacts,
		};
	}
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
	const counted = on.filter(d => wakes.some(w => w.dataset === d.dataset));
	const change = [...new Set(counted.map(setOn))];
	// Named again only when it differs from the datasets the wakes were in.
	let advice = '';
	if (change.length === 0) advice = ', where SpinWatch no longer sees atime on';
	else if (wakes.some(w => !change.includes(w.dataset)))
		advice = `, so the ${change.length === 1 ? 'dataset to change is' : 'datasets to change are'} ${names(change)}`;
	if (evidence) sentences.push(`${evidence}${advice}.`);
	const flagged = counted.length > 0 || findings.some(f => f.relatime !== 'on');
	return {
		...base,
		verdict: flagged ? 'flag' : 'info',
		summary: `${sentences.join(' ')} TrueNAS creates pools with atime off.`,
		...(flagged
			? { remedy: { text: 'Turn atime off where it is set (Datasets → Edit → Advanced Options → Enable Atime).' } }
			: {}),
		facts: [...on.map(d => ({ label: d.dataset, value: `${sourceFact(d)} · relatime ${d.relatime}` })), ...wakeFacts],
	};
}
