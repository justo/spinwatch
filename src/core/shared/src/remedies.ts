// System changes (#425): remedies SpinWatch can guide or apply, each with the evidence it has seen.

import { releaseOf } from './truenasVersion';

// TrueNAS 27 stopped granting SYSTEM_CRON_WRITE as a standalone privilege (#488).
export function remedyWriteRole(version: string | null | undefined) {
	const release = releaseOf(version);
	return release !== null && release >= '27.00' ? 'Full Admin' : 'SYSTEM_CRON_WRITE';
}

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

// The managed path (#430). Field order is the fingerprint's canonical form,
// shared with the probe (src/probe/internal/remedies/testdata/fingerprint.json).
export type ManagedInitScript = {
	command: string;
	when: 'PREINIT' | 'POSTINIT' | 'SHUTDOWN';
	timeout: number;
	comment: string;
};
export type ManagedCronJob = {
	command: string;
	description: string;
	user: 'root';
	schedule: { minute: string; hour: string; dom: string; month: string; dow: string };
};
export type ManagedPlan = {
	remedy: RemedyId;
	init_scripts: ManagedInitScript[];
	cron_jobs: ManagedCronJob[];
	run_after_apply: number[];
};
export type ManagedPreview = { plan: ManagedPlan; fingerprint: string };

export type RemedyActionCode =
	| 'ok'
	| 'invalid'
	| 'fingerprint_mismatch'
	| 'busy'
	| 'unreachable'
	| 'auth_failed'
	| 'missing_role'
	| 'drift'
	| 'partial'
	| 'run_failed'
	| 'undo_incomplete'
	| 'failed'
	| 'unavailable';
export type RemedyEntryRef = { kind: 'init_script' | 'cron_job'; id: number; reason?: string };
export type RemedyActionResult = {
	ok: boolean;
	code: RemedyActionCode;
	message: string;
	init_ids: number[];
	cron_ids: number[];
	created: RemedyEntryRef[];
	kept: RemedyEntryRef[];
	deleted: RemedyEntryRef[];
	refused: RemedyEntryRef[];
	runs: { cron_id: number; job_id: number; state: string; error?: string }[];
};

// The SYSTEM_CRON_WRITE key: never the key itself, on any route.
// `paused_for` is set while the TrueNAS address differs from the one the key was
// entered for (empty when that is unknown): stored, but lent to nothing.
export type RemedyWriteKeyInfo =
	| { configured: false }
	| { configured: true; username: string; updated_at: number; paused_for?: string };

export type RemedyManagedView = {
	available: boolean;
	reason: string;
	key: RemedyWriteKeyInfo;
	// The entries SpinWatch created and may undo; null when it created none.
	recorded: { init_ids: number[]; cron_ids: number[]; applied_at: number } | null;
	can_undo: boolean;
};

export type RemedyView = {
	id: RemedyId;
	title: string;
	summary: string;
	// Whether SpinWatch has measured the problem on a drive. Informational: every remedy is available either way.
	offered: boolean;
	// What to tell the operator when it has not.
	not_offered: string | null;
	evidence: RemedyEvidenceView[];
	changes: string[];
	costs: string[];
	links: RemedyLink[];
	version: RemedyVersionView;
	status: RemedyStatusView;
	diy: RemedyDiyPlan;
	managed: RemedyManagedView;
};

export type SystemChanges = { enabled: boolean; remedies: RemedyView[] };

// The Settings kill switch. Absent or anything but 'false' leaves the section on.
export const SYSTEM_CHANGES_KEY = 'system_changes_enabled';

export function systemChangesEnabled(config: Record<string, string | undefined>): boolean {
	return config[SYSTEM_CHANGES_KEY] !== 'false';
}
