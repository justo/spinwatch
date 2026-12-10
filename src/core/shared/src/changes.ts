// Change markers and the before/after comparison around one (#428). A marker's
// kind only names it; the comparison never reads the kind, so a new recorder
// (#427's remedy status) adds a kind here and calls `recordMarker`, nothing else.

export const CHANGE_MARKER_KINDS = {
	hdd_standby_changed: 'HDD Standby changed',
	operator: 'Marked by the operator',
	remedy_entered: 'Remedy came into effect',
	remedy_left: 'Remedy left effect',
	capture_changed: 'Activity capture changed',
} as const;
export type ChangeMarkerKind = keyof typeof CHANGE_MARKER_KINDS;

export const CHANGE_MARKER_SOURCES = {
	detected: 'detected',
	applied: 'applied by SpinWatch',
	operator: 'marked by the operator',
} as const;
export type ChangeMarkerSource = keyof typeof CHANGE_MARKER_SOURCES;

// A drive marker carries the pool the drive was in when it was recorded.
export type ChangeMarkerScope =
	| { type: 'system' }
	| { type: 'pool'; pool: string }
	| { type: 'drive'; disk_id: number; pool: string | null };

export type ChangeMarker = {
	id: number;
	at: number; // unix seconds
	kind: ChangeMarkerKind;
	source: ChangeMarkerSource;
	scope: ChangeMarkerScope;
	label: string;
	detail: string | null;
	created_at: number;
};

export type NewOperatorMarker = {
	at: number;
	label: string;
	scope: { type: 'system' } | { type: 'pool'; pool: string } | { type: 'drive'; disk_id: number };
};

// What capped the window: `default` is the requested length, `now` the time since
// the marker, `data` the oldest retained reading, `marker` a neighbouring change.
export type ComparisonLimit = 'default' | 'now' | 'data' | 'marker';

// null: none named on that side, where attribution could have hidden this cause.
export type ComparisonCause = { process: string; source: string; before: number | null; after: number | null };

export type ComparisonSide = {
	from: number;
	to: number;
	covered_seconds: number; // observed time inside the window; gaps are excluded, not awake
	known_seconds: number; // covered time with a readable power state for every member
	asleep_share: number | null; // 0..1 of known_seconds; null with nothing known
	wakes: number; // wakes detected inside covered time
	wakes_per_day: number | null; // per covered day; null under an hour covered
	unattributed: number; // wakes with no primary cause
};

export type ComparisonSubject = {
	kind: 'pool' | 'drive';
	pool: string | null;
	disk_id: number | null;
	name: string;
	before: ComparisonSide;
	after: ComparisonSide;
	causes: ComparisonCause[]; // top causes across both sides, by total wakes
};

export type ChangeComparison = {
	marker: ChangeMarker;
	window_seconds: number; // each side; 0 when no comparison is possible
	requested_seconds: number;
	limited_by: ComparisonLimit[];
	capture_changed?: true; // wake cause names are incomparable across this window
	short: boolean; // under a day each side: too little to read a daily rhythm from
	coverage: 'power_poll' | 'daemon_sessions' | 'mixed' | 'none';
	subjects: ComparisonSubject[];
};
