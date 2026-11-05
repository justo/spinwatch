// System changes (#425): remedies SpinWatch can guide, offered only on evidence.

export type RemedyId = 'truenas-spindown';

// Filled in by status detection (#427); until then every remedy reads `unknown`.
export type RemedyState =
	| 'not_applied'
	| 'applied_by_hand'
	| 'applied_by_spinwatch'
	| 'partial'
	| 'lapsed'
	| 'drifted'
	| 'unknown';

export type RemedyStatusView = { state: RemedyState; summary: string; facts: { label: string; value: string }[] };

// targeted: this NAS runs a release the remedy declares. untargeted: it runs
// another. unknown: SpinWatch could not read the release.
export type VersionGate = 'targeted' | 'untargeted' | 'unknown';

export type RemedyVersionView = {
	targets: string[];
	verified_in: string;
	nas: string | null;
	gate: VersionGate;
	note: string | null;
};

export type RemedyEvidenceView = {
	kind: 'timer_reset' | 'wake_cause';
	// The #404 cause for a wake_cause, null for a timer reset.
	cause: string | null;
	disk_id: number;
	disk: string;
	pool: string;
	model: string | null;
	summary: string;
};

export type RemedyStep = { text: string; value?: string };

export type RemedyArtefact =
	| { id: string; title: string; kind: 'code'; language: 'sh'; content: string }
	| { id: string; title: string; kind: 'steps'; steps: RemedyStep[] };

export type ScriptHostKind = 'ssd' | 'always_on' | 'placeholder';

export type ScriptHost = {
	pool: string | null;
	kind: ScriptHostKind;
	reason: string;
	path: string;
};

export type RemedyVariant = { host: ScriptHost; artefacts: RemedyArtefact[]; undo: RemedyArtefact };

export type RemedyDiyPlan = { intro: string; variants: RemedyVariant[] };

export type RemedyLink = { label: string; url: string };

export type RemedyView = {
	id: RemedyId;
	title: string;
	summary: string;
	offered: boolean;
	// Why it is not offered, when it is not.
	not_offered: string | null;
	evidence: RemedyEvidenceView[];
	changes: string[];
	costs: string[];
	links: RemedyLink[];
	version: RemedyVersionView;
	status: RemedyStatusView;
	// Rendered only for an offered remedy: a script is never handed out without evidence.
	diy: RemedyDiyPlan | null;
	managed: { available: boolean; reason: string };
};

export type SystemChanges = { enabled: boolean; remedies: RemedyView[] };

// The Settings kill switch. Absent or anything but 'false' leaves the section on.
export const SYSTEM_CHANGES_KEY = 'system_changes_enabled';

export function systemChangesEnabled(config: Record<string, string | undefined>): boolean {
	return config[SYSTEM_CHANGES_KEY] !== 'false';
}
