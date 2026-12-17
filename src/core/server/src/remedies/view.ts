import {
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
import { managedBlocker } from './policy';
import type { Evidence, Remedy, RemedyContext } from './types';
import { versionGate, verifiedOn } from './version';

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
	// The connection key is Full Admin, so it applies fixes itself.
	platformAdmin: boolean;
	recorded: Map<RemedyId, NonNullable<RemedyManagedView['recorded']>>;
};

const NO_MANAGED_FACTS: ManagedFacts = {
	key: { configured: false },
	platformConfigured: false,
	platformAdmin: false,
	recorded: new Map(),
};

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
		gate === 'unknown'
			? `Could not read this NAS’s TrueNAS release. Verified on ${targets.join(', ')} (${verified}).`
			: gate === 'targeted' && verifiedOn(r.targets, nas)
				? null
				: `Verified on TrueNAS ${targets.join(', ')} (${verified}); this NAS runs ${nas}. Check the upstream bug first.`;
	return { targets, verified_in: verified, nas, gate, note };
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
		platform_key_writes: facts.platformAdmin,
		recorded,
		can_undo: recorded !== null && (facts.platformAdmin || facts.key.configured) && facts.platformConfigured,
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
		diy: r.plan(inputs.context),
		managed: managed(r, gate, inputs.version, inputs.managed ?? NO_MANAGED_FACTS),
	};
}

export function buildSystemChanges(inputs: ViewInputs, remedies: Remedy[] = REMEDIES): SystemChanges {
	if (!inputs.enabled) return { enabled: false, remedies: [] };
	return { enabled: true, remedies: remedies.map(r => remedyView(r, inputs)) };
}
