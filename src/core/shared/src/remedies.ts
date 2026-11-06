// System changes (#425): remedies SpinWatch can guide, offered only on evidence.

export type RemedyId = 'truenas-spindown';

export const REMEDY_STATES = [
	'not_applied',
	'applied_by_hand',
	'applied_by_spinwatch',
	'partial',
	'lapsed',
	'drifted',
	'unknown',
] as const;
export type RemedyState = (typeof REMEDY_STATES)[number];

export function isRemedyState(v: unknown): v is RemedyState {
	return typeof v === 'string' && (REMEDY_STATES as readonly string[]).includes(v);
}

// A fix that is or was in effect keeps its card, steps and undo, evidence or not:
// applying it is what makes the evidence go away.
export const ACTIVE_STATES: ReadonlySet<RemedyState> = new Set<RemedyState>([
	'applied_by_hand',
	'applied_by_spinwatch',
	'partial',
	'lapsed',
	'drifted',
]);

export type RemedyStatusView = {
	state: RemedyState;
	summary: string;
	facts: { label: string; value: string }[];
	// Whether the fix is doing its job now: false while a reload waits for the hourly run.
	in_effect: boolean | null;
	// Both tagged entries are in place, so the effect is this fix's and not something else's.
	confirmed: boolean;
};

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
	// Rendered for an offered remedy, or one in ACTIVE_STATES so its undo stays reachable.
	diy: RemedyDiyPlan | null;
	managed: { available: boolean; reason: string };
};

export type SystemChanges = { enabled: boolean; remedies: RemedyView[] };

// The Settings kill switch. Absent or anything but 'false' leaves the section on.
export const SYSTEM_CHANGES_KEY = 'system_changes_enabled';

export function systemChangesEnabled(config: Record<string, string | undefined>): boolean {
	return config[SYSTEM_CHANGES_KEY] !== 'false';
}
