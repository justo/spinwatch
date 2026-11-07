import type {
	ManagedPlan,
	RemedyArtefact,
	RemedyDiyPlan,
	RemedyId,
	RemedyLink,
	RemedyStatusView,
	ScriptHost,
} from '@spinwatch/shared';
import type { TimerResetOutcome } from '../inspection/timerReset';

// See the `src/remedies/` row in src/core/server/CLAUDE.md.

type DriveRef = { diskId: number; disk: string; pool: string; model: string | null };

// One observation a remedy may be offered on. `timer_reset` is #409's per-drive
// observe step, every outcome included so `applies` decides what counts.
export type TimerResetEvidence = DriveRef & {
	kind: 'timer_reset';
	outcome: TimerResetOutcome;
	// The longest stretch past the bar, measured even while the rule is paused.
	qualifyingSeconds: number | null;
	// The drive's own EPC Standby Z in seconds, when enabled.
	driveTimerSeconds: number | null;
	summary: string;
};

// #404's attribution of a wake or quiet stretch to a named cause. Nothing
// produces it yet; `applies` already accepts it so #404 plugs in without a change here.
export type WakeCauseEvidence = DriveRef & {
	kind: 'wake_cause';
	cause: 'temperature_read' | 'smart_alert' | (string & {});
	count: number;
	lastAt: number;
	summary: string;
};

export type Evidence = TimerResetEvidence | WakeCauseEvidence;

// A pool SpinWatch has reason to believe never sleeps, so a file read there wakes nothing.
export type HostPool = { pool: string; kind: 'ssd' | 'always_on' };

export type RemedyContext = {
	hostPools: HostPool[];
	// The filesystem root TrueNAS mounts pools under; injected only by tests.
	mountRoot?: string;
};

export type VersionTarget = { release: string; verifiedIn: string };

export type RemedyPlan = RemedyDiyPlan;

// The captured shapes (testdata/midclt/remedy-*.json), already narrowed by the
// probe to entries whose tag field starts with REMEDY_TAG_PREFIX.
export type InitScriptFact = {
	id: number;
	type: string;
	command: string;
	when: string;
	enabled: boolean;
	timeout: number;
	comment: string;
};
export type CronJobFact = {
	id: number;
	command: string;
	description: string;
	user: string;
	enabled: boolean;
	stdoutHidden: boolean;
	stderrHidden: boolean;
	schedule: { minute: string; hour: string; dom: string; month: string; dow: string };
};

// What the read-only side knows. Null is "could not read", never "none".
export type RemedyFacts = {
	now: number;
	drivetempLoaded: boolean | null;
	initScripts: InitScriptFact[] | null;
	cronJobs: CronJobFact[] | null;
	// Ids of the entries SpinWatch itself created (#430); absent until then.
	managed?: { initIds: number[]; cronIds: number[] };
	// #404's command trace; absent until it exists.
	trace?: { smartAlertOutsideWindowAt: number | null };
	// Whether this NAS runs a release the remedy targets: only there does an absent
	// driver mean someone removed it, rather than a release that never loads it.
	targeted: boolean;
	// What earlier passes saw, so a fix can be said to have lapsed. `loadedSeenAt` is
	// when the driver was first seen loaded again after being in effect.
	history: { inEffectAt: number | null; completeAt: number | null; loadedSeenAt: number | null };
};

export type RemedyStatus = Omit<RemedyStatusView, 'in_effect' | 'confirmed'> & {
	// What this pass observed, folded into history by the recorder.
	inEffect: boolean | null;
	complete: boolean;
};

// A remedy is data plus pure functions: nothing here reads the database, the
// probe or the clock. `context.ts` gathers the inputs; `view.ts` assembles the page.
export type Remedy = {
	id: RemedyId;
	title: string;
	summary: string;
	targets: VersionTarget[];
	changes: string[];
	costs: string[];
	links: RemedyLink[];
	// The subset of the evidence that justifies offering it; empty means no offer.
	applies(evidence: Evidence[]): Evidence[];
	notOffered: string;
	plan(context: RemedyContext): RemedyPlan;
	status(facts: RemedyFacts): RemedyStatus;
	// The entries the managed path creates (#430); absent means DIY only.
	managedPlan?(): ManagedPlan;
};

export type { RemedyArtefact, ScriptHost };
