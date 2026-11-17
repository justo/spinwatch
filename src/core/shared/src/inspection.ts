// Sleep inspection (#220): every input the advice surface reads, per pool and per
// drive, with what it says now. Flagged rows lead, each with its remedy (#533).

// shipped: an input whose evaluation exists. not_built: open work. not_planned:
// closed without shipping; any raw data shown is ungraded.
export type InspectionStatus = 'shipped' | 'not_built' | 'not_planned';

// flag: the input says this is costing sleep. ok: it looked and found nothing.
// info: data with no verdict attached. unknown: not enough to judge.
// none: nothing to show.
export type InspectionVerdict = 'flag' | 'ok' | 'info' | 'unknown' | 'none';

// group sets facts from different sources apart, so a reader never takes one column for the other.
export type InspectionFact = { label: string; value: string; group?: string };

// What to do about a flagged row. `to` is an in-app route, labelled by `link`.
export type InspectionRemedy = { text: string; to?: string; link?: string };

export type InspectionCheck = {
	id: string;
	input: string;
	issues: number[];
	status: InspectionStatus;
	verdict: InspectionVerdict;
	summary: string;
	facts: InspectionFact[];
	alerts: { title: string; severity: string }[];
	// Share of time a flagged row measures as lost, when it measures one; orders flagged rows.
	cost?: number;
	remedy?: InspectionRemedy;
};

// A recent change marker touching the drive, linking to its before/after (#428).
export type InspectionChange = { marker_id: number; at: number; label: string };

export type InspectionDisk = {
	disk_id: number;
	name: string;
	model: string | null;
	tier: string | null;
	checks: InspectionCheck[];
	changes: InspectionChange[];
};

export type InspectionPool = {
	pool: string; // '' = drives with no pool
	checks: InspectionCheck[];
	disks: InspectionDisk[];
};

export type SleepInspection = {
	generated_at: number;
	recording: boolean;
	coverage_24h: number; // share of the last 24h SpinWatch was observing
	pools: InspectionPool[];
};
