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
		keeps: 'every running container appends to its log there, and image and container layers are written on top',
		remedy: "moving Docker's data-root to an SSD pool",
		severity: 'warn',
	},
	system_dataset: {
		noun: 'the TrueNAS system dataset',
		keeps: 'middleware writes its databases, reporting data and syslog there every few seconds, idle NAS or not',
		remedy: 'moving the system dataset to an SSD pool (System → Advanced → Storage)',
		severity: 'warn',
	},
	app_data: {
		noun: 'app configuration and state',
		keeps: 'apps write config, databases and state there whenever they run',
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
	return parsed.filter(
		(f): f is PlacementFact =>
			!!f &&
			typeof f === 'object' &&
			typeof (f as PlacementFact).kind === 'string' &&
			typeof (f as PlacementFact).pool === 'string' &&
			(f as PlacementFact).pool !== '' &&
			typeof (f as PlacementFact).dataset === 'string',
	);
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

// describePlacement renders the "because …" clause shared by both halves of the
// rule, so the standing alert and the observed one explain the cause the same way.
export function describePlacement(fact: PlacementFact): string {
	const copy = placementCopy(fact.kind);
	return `${fact.pool} hosts ${copy.noun} (${fact.dataset}) — ${copy.keeps}.`;
}
