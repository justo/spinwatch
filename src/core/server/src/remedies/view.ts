import type {
	RemedyEvidenceView,
	RemedyId,
	RemedyState,
	RemedyStatusView,
	RemedyView,
	RemedyVersionView,
	SystemChanges,
	VersionGate,
} from '@spinwatch/shared';
import { REMEDIES } from './registry';
import type { Evidence, Remedy, RemedyContext } from './types';
import { versionGate } from './version';

export type ViewInputs = {
	enabled: boolean;
	evidence: Evidence[];
	context: RemedyContext;
	version: string | null;
	// The poll loop's last verdict per remedy (#427); absent means never checked.
	statuses?: Map<RemedyId, RemedyStatusView>;
};

export const NOT_CHECKED: RemedyStatusView = {
	state: 'unknown',
	summary: 'SpinWatch has not checked whether this is in effect yet.',
	facts: [],
};

// A fix that is or was in effect keeps its card, steps and undo, evidence or not:
// applying it is what makes the evidence go away.
export const ACTIVE_STATES = new Set<RemedyState>([
	'applied_by_hand',
	'applied_by_spinwatch',
	'partial',
	'lapsed',
	'drifted',
]);

// The managed path lands with #430; until then no gate can open it.
export const MANAGED_PATH_BUILT = false;

function evidenceView(e: Evidence): RemedyEvidenceView {
	return {
		kind: e.kind,
		cause: e.kind === 'wake_cause' ? e.cause : null,
		disk_id: e.diskId,
		disk: e.disk,
		pool: e.pool,
		model: e.model,
		summary: e.summary,
	};
}

function versionView(r: Remedy, nas: string | null, gate: VersionGate): RemedyVersionView {
	const targets = r.targets.map(t => t.release);
	const verified = r.targets.map(t => t.verifiedIn).join(', ');
	const note =
		gate === 'targeted'
			? null
			: gate === 'untargeted'
				? `Verified on TrueNAS ${targets.join(', ')} (${verified}); this NAS runs ${nas}. Check the upstream bug before using it on another release.`
				: `SpinWatch could not read this NAS’s TrueNAS release. This was verified on ${targets.join(', ')} (${verified}).`;
	return { targets, verified_in: verified, nas, gate, note };
}

function managed(r: Remedy, gate: VersionGate, nas: string | null): RemedyView['managed'] {
	if (gate === 'untargeted') {
		return {
			available: false,
			reason: `Not offered on TrueNAS ${nas}: it targets ${r.targets.map(t => t.release).join(', ')}.`,
		};
	}
	if (!MANAGED_PATH_BUILT) {
		return {
			available: false,
			reason: 'Coming: SpinWatch applying and undoing this for you, with a preview and your confirmation (#430).',
		};
	}
	if (gate === 'unknown')
		return { available: false, reason: 'Needs the NAS’s TrueNAS release, which SpinWatch could not read.' };
	return { available: true, reason: '' };
}

export function remedyView(r: Remedy, inputs: ViewInputs): RemedyView {
	const why = r.applies(inputs.evidence);
	const offered = why.length > 0;
	const gate = versionGate(r.targets, inputs.version);
	const status = inputs.statuses?.get(r.id) ?? NOT_CHECKED;
	return {
		id: r.id,
		title: r.title,
		summary: r.summary,
		offered,
		not_offered: offered ? null : r.notOffered,
		evidence: why.map(evidenceView),
		changes: r.changes,
		costs: r.costs,
		links: r.links,
		version: versionView(r, inputs.version, gate),
		status,
		diy: offered || ACTIVE_STATES.has(status.state) ? r.plan(inputs.context) : null,
		managed: managed(r, gate, inputs.version),
	};
}

export function buildSystemChanges(inputs: ViewInputs, remedies: Remedy[] = REMEDIES): SystemChanges {
	if (!inputs.enabled) return { enabled: false, remedies: [] };
	return { enabled: true, remedies: remedies.map(r => remedyView(r, inputs)) };
}
