import type { PlacementFact } from '../../probe-client';

// The configuration half of #130, kept beside the rule that consumes it.
//
// Behavioural detection can only speak while a workload is running: stop the
// container and the alert clears, even though the pool is still configured to
// be woken the moment it starts again. A placement fact is the standing
// version of the same statement — it names what lives on the pool, so the copy
// can say *why* the pool will never sleep and what to move.

// Per-kind copy. `keep` is what the pool cannot stop doing; `remedy` is the
// move. Kinds the probe reports that this build doesn't recognise fall through
// to GENERIC_PLACEMENT rather than being dropped — a newer probe teaching an
// older web build a new kind should degrade to vaguer wording, not silence.
type PlacementCopy = { noun: string; keeps: string; remedy: string; severity: 'info' | 'warn' };

const PLACEMENT_COPY: Record<string, PlacementCopy> = {
	docker_root: {
		noun: "Docker's data-root",
		keeps: 'every running container appends to its log there',
		remedy: "moving Docker's data-root to an SSD pool",
		severity: 'warn',
	},
	system_dataset: {
		noun: 'the TrueNAS system dataset',
		keeps: 'middleware writes its databases and logs there every few seconds, idle NAS or not',
		remedy: 'moving the system dataset to an SSD pool (System → Advanced → Storage)',
		severity: 'warn',
	},
	app_data: {
		noun: 'app configuration and state',
		keeps: 'apps write config and state there whenever they run',
		remedy: 'moving the apps dataset to an SSD pool',
		severity: 'info',
	},
};

const GENERIC_PLACEMENT: PlacementCopy = {
	noun: 'continuously-written data',
	keeps: 'it is written to on an ongoing basis',
	remedy: 'moving it to an SSD pool',
	severity: 'info',
};

export function placementCopy(kind: string): PlacementCopy {
	return PLACEMENT_COPY[kind] ?? GENERIC_PLACEMENT;
}

// readPlacementFacts parses the poll loop's `pool_placement` snapshot,
// dropping anything malformed. A rule pass must survive a probe that sends
// something unexpected, so this validates rather than casts.
export function readPlacementFacts(raw: string | undefined): PlacementFact[] {
	if (!raw) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	return parsed.filter((f): f is PlacementFact => {
		if (!f || typeof f !== 'object') return false;
		const c = f as PlacementFact;
		// pool and dataset both carry copy — a blank one renders "hosts ()" —
		// while path is optional and only has to be a string when it is there.
		return (
			typeof c.kind === 'string' &&
			typeof c.pool === 'string' &&
			c.pool !== '' &&
			typeof c.dataset === 'string' &&
			c.dataset !== '' &&
			(c.path === undefined || typeof c.path === 'string') &&
			(c.source === undefined || typeof c.source === 'string') &&
			(c.pool_set === undefined || typeof c.pool_set === 'boolean')
		);
	});
}

// dedupePlacement drops an app_data fact whose dataset contains the pool's
// Docker data-root. On TrueNAS the data-root lives at `<pool>/ix-apps/docker`,
// so both kinds describe the same tree — and "the Docker data-root is here" is
// the more specific, more actionable of the two.
export function dedupePlacement(facts: PlacementFact[]): PlacementFact[] {
	const dockerByPool = new Map<string, string>();
	for (const f of facts) {
		if (f.kind === 'docker_root') dockerByPool.set(f.pool, f.dataset);
	}
	return facts.filter(f => {
		if (f.kind !== 'app_data') return true;
		const docker = dockerByPool.get(f.pool);
		return !(docker && (docker === f.dataset || docker.startsWith(`${f.dataset}/`)));
	});
}

// describeDataset names the dataset, with its mountpoint when the probe sent
// one — recognising the path is how a user confirms the finding is about the
// pool they were thinking of.
export function describeDataset(fact: PlacementFact): string {
	return fact.path ? `${fact.dataset} (${fact.path})` : fact.dataset;
}

// joinRemedies renders one clause per distinct move, so a pool hosting both the
// system dataset and the Docker data-root is told about both rather than
// whichever happened to sort first.
export function joinRemedies(remedies: string[]): string {
	const unique = [...new Set(remedies)];
	if (unique.length <= 1) return unique[0] ?? '';
	return `${unique.slice(0, -1).join(', ')} and ${unique[unique.length - 1]}`;
}

// A fact the probe read from TrueNAS' own configuration rather than inferring
// from the host mount table. An absent `source` is a probe predating #225, so
// it grades as inference — the safe direction.
export function isPlatformSourced(fact: PlacementFact): boolean {
	return fact.source === 'platform';
}

// describePlacement renders the "because …" clause shared by both halves of the
// rule, so the standing alert and the observed one explain the cause the same way.
export function describePlacement(fact: PlacementFact): string {
	const copy = placementCopy(fact.kind);
	return `${fact.pool} hosts ${copy.noun} (${fact.dataset}) — ${copy.keeps}.`;
}
