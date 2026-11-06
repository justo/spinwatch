import {
	ACTIVE_STATES,
	type RemedyEvidenceView,
	type RemedyId,
	type RemedyManagedView,
	type RemedyWriteKeyInfo,
	type RemedyStatusView,
	type RemedyView,
	type RemedyVersionView,
	type SystemChanges,
	type VersionGate,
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
	managed?: ManagedFacts;
};

export type ManagedFacts = {
	key: RemedyWriteKeyInfo;
	platformConfigured: boolean;
	recorded: Map<RemedyId, NonNullable<RemedyManagedView['recorded']>>;
};

const NO_MANAGED_FACTS: ManagedFacts = { key: { configured: false }, platformConfigured: false, recorded: new Map() };

export const NOT_CHECKED: RemedyStatusView = {
	state: 'unknown',
	summary: 'SpinWatch has not checked whether this is in effect yet.',
	facts: [],
	in_effect: null,
	confirmed: false,
};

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

// Why the managed path cannot apply right now, or null when it can. The action
// routes ask the same question before anything reaches the probe.
export function managedBlocker(r: Remedy, gate: VersionGate, nas: string | null, facts: ManagedFacts): string | null {
	if (!r.managedPlan) return 'SpinWatch cannot manage this one; follow the steps yourself.';
	if (gate === 'untargeted')
		return `Not offered on TrueNAS ${nas}: it targets ${r.targets.map(t => t.release).join(', ')}.`;
	if (gate === 'unknown') return 'Needs the NAS’s TrueNAS release, which SpinWatch could not read.';
	if (!facts.platformConfigured) return 'Needs SpinWatch connected to TrueNAS (Settings › TrueNAS).';
	if (!facts.key.configured) return 'Needs a TrueNAS API key with the SYSTEM_CRON_WRITE role, entered below.';
	return null;
}

// Undo needs only the key and something recorded: never the version gate, so a
// fix stays removable after a TrueNAS upgrade.
function managed(r: Remedy, gate: VersionGate, nas: string | null, facts: ManagedFacts): RemedyManagedView {
	const blocker = managedBlocker(r, gate, nas, facts);
	const recorded = facts.recorded.get(r.id) ?? null;
	return {
		available: blocker === null,
		reason: blocker ?? '',
		key: facts.key,
		recorded,
		can_undo: recorded !== null && facts.key.configured && facts.platformConfigured,
	};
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
		managed: managed(r, gate, inputs.version, inputs.managed ?? NO_MANAGED_FACTS),
	};
}

export function buildSystemChanges(inputs: ViewInputs, remedies: Remedy[] = REMEDIES): SystemChanges {
	if (!inputs.enabled) return { enabled: false, remedies: [] };
	return { enabled: true, remedies: remedies.map(r => remedyView(r, inputs)) };
}
