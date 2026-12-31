import type { ActorSource, CauseSource, PossibleCause, DriveProfile, ProbeSensorFailure } from '@spinwatch/shared';

// Wire types for the browser API. Mirrors what src/core/server/src/routes/api
// serves; the request layer that fetches them is in ./index.ts.

// Kept in step with `Tier` in shared/src/power.ts, which the disk_states CHECK
// constraint enforces. 'unreadable' (#204) was missing here, which let a
// Record<Tier, …> lookup table typecheck while a real tier fell through it.
export type Tier = 'spinning' | 'low_power' | 'sleep' | 'unreadable' | 'unsupported';

// Which sensor produced a wake attribution: a process (`ActorSource`) or a cause
// with no process behind it — ZFS maintenance, a ZFS txg flush, or the journal.
export type AttributionSource = ActorSource | CauseSource;

export type Disk = {
	id: number;
	device: string;
	label: string | null;
	pool: string | null;
	model: string | null;
	serial: string | null;
	spec_id: string | null;
	current_raw_state: string | null; // e.g. "IDLE_B", "STANDBY_Z"
	// TrueNAS settings from the last poll. Only the disk list carries them.
	hdd_standby?: string | null;
	adv_power_mgmt?: string | null;
	// Power levels seen in the last 30 days. Only the disk list carries them.
	observed_states?: string[];
	// What ZFS thinks of this drive (#209): the vdev state string from
	// `zpool status`, e.g. FAULTED, plus zpool's free-text reason. Null when
	// there is no reading — a pool-less drive, a probe predating #209, or a
	// pool whose status could not be read. None of those mean "unhealthy".
	vdev_state?: string | null;
	vdev_note?: string | null;
	// zpool's READ/WRITE/CKSUM columns for this drive. They never decide how the
	// drive is graded — the state string does that — but they say how bad it has
	// got, so they ride along in the pill's tooltip.
	vdev_read?: number;
	vdev_write?: number;
	vdev_cksum?: number;
	// Role in its pool and the vdev holding it ("raidz2-0"), from zpool status (#310).
	// A '' group is a single-disk vdev; null is unknown (an older probe).
	vdev_class?: string | null;
	vdev_group?: string | null;
	current_tier: Tier | null; // null = never observed, which is not "asleep"
	last_state_change: number | null;
	// When the probe last reported this disk, and whether that is recent enough
	// to still count it as attached (#286). An absent disk keeps its last
	// observed tier — `present` is what stops that being drawn as live.
	last_seen_at: number | null;
	present: boolean;
	wake_count_24h: number;
	wake_count_7d: number;
	profile: DriveProfile;
};

export type DiskState = {
	id: number;
	disk_id: number;
	raw_state: string;
	tier: Tier;
	recorded_at: number;
};

// A member drive of a wake event.
export type WakeDisk = {
	disk_id: number;
	device: string;
	label: string | null;
};

// The scheduled TrueNAS task an activity started on (#236), as the API sends it.
export type ScheduledMatchDTO = {
	kind: string;
	task_id: number;
	name: string;
	schedule: string;
	fired_at: number;
	running?: true;
};

// Wake event with the primary attribution inlined (highest-confidence waker).
// One event represents a pool wake: the drives that spun up in the same poll
// tick on that pool are its members in `disks` (one drive or many) (#23).
export type WakeEvent = {
	id: number;
	pool: string | null;
	woken_at: number;
	disks: WakeDisk[];
	waker_pid: number | null;
	waker_process: string | null;
	container_id: string | null;
	container_name: string | null;
	// Container context (#172), joined from the attribution's identity. Null
	// outside a container or when the container is not compose-managed.
	container_image: string | null;
	compose_project: string | null;
	compose_service: string | null;
	attribution_source: AttributionSource | null;
	attribution_status?: 'confirmed' | 'unavailable' | 'unresolved' | null;
	attribution_updated?: true;
	attribution_confidence: 'high' | 'medium' | 'low' | 'unknown' | null;
	possible_cause?: PossibleCause | null;
	// Identity behind the primary attribution (#171). Null on pre-identity wakes
	// and on non-file causes, which capture no /proc facts to normalise.
	identity_id: number | null;
	// Other writers in first-write order, or simultaneous causes (#299).
	waker_ties?: WakeTie[];
	scheduled?: ScheduledMatchDTO | null;
};

export type WakeTie = {
	process_name: string;
	source: AttributionSource;
	identity_id: number | null;
};

export type WakeAttribution = {
	id: number;
	process_name: string;
	pid: number | null;
	container_id: string | null;
	container_name: string | null;
	container_image: string | null;
	compose_project: string | null;
	compose_service: string | null;
	pool: string | null;
	source: AttributionSource;
	read_count: number;
	write_count: number;
	first_event_at: number;
	last_event_at: number;
	confidence: 'high' | 'medium' | 'low' | 'unknown';
	// Provenance (#56) — present on wakes recorded after the upgrade.
	raw_process_name: string | null;
	enrichment_source: string | null;
	dataset: string | null;
	detail: string | null; // source-specific summary (txg bytes flushed, journal line)
	score: number | null;
	is_primary?: boolean;
	// To the primary: `tie` cannot be separated from it; `flush` is the txg that
	// committed its writes, so not a cause of its own.
	relation?: 'tie' | 'flush' | null;
	identity_id: number | null;
	scheduled?: ScheduledMatchDTO | null;
};

// A continuous IO attribution session (#84): a ranged interval of activity by
// one identity (process + container + pool), coalesced across short idle gaps.
// Where a wake is a single labelled instant, this is a time series — what kept a
// pool busy over an interval. Renders as a bar on the timeline's activity track.
// One ZFS maintenance run, as the API returns it (#210). Seconds, like every
// other timestamp on the wire; the store converts to ms.
export type MaintenanceSpanDTO = {
	id: number;
	pool: string;
	kind: string;
	started_at: number;
	ended_at: number | null;
	/** 1 when this run is what spun the pool up — same meaning as on a session. */
	woke_disk: number;
	scheduled?: ScheduledMatchDTO | null;
};

export type ActivitySession = {
	wake_pending?: 'power' | 'evidence';
	type: 'session';
	id: number;
	process_name: string;
	container_id: string;
	container_name: string;
	pool: string;
	dataset: string | null;
	started_at: number;
	ended_at: number;
	read_count: number;
	write_count: number;
	sample_count: number;
	active_seconds: number;
	open: number; // 1 while live, 0 once finalized
	// 1 when a wake was attributed to this session — i.e. this run of IO is what
	// spun the pool up. Derived server-side by joining the session to the wake's
	// primary attribution; absent on responses from an older web build.
	woke_disk?: number;
	wake_event_ids?: number[];
	wake_evidence?: { source: string; confidence: string; detail: string | null; miss_count?: number }[];
	// Joined from the session's attribution identity (#78). `process_name` is the
	// enriched display name; `raw_process` is the comm as captured.
	raw_process: string | null;
	scheduled?: ScheduledMatchDTO | null;
	known_cause: string | null;
	// Key for the identity detail panel (#171); null on pre-identity sessions.
	identity_id: number | null;
	// Container context (#172). Null on sessions written before identities
	// existed; '' when the container is not compose-managed.
	container_image: string | null;
	compose_project: string | null;
	compose_service: string | null;
};

// A wake's primary cause that no session or span carries (a txg flush, a
// journal line, file IO with continuous attribution off), from /activity.
export type WakeActivityDTO = {
	wake_event_ids?: number[];
	type: 'wake';
	id: number;
	source: string; // an ActorSource or a CauseSource
	process_name: string;
	raw_process_name: string | null;
	identity_id: number | null;
	container_id: string | null;
	container_name: string | null;
	pool: string;
	dataset: string | null;
	first_event_at: number;
	last_event_at: number;
	read_count: number;
	write_count: number;
	confidence: string;
	detail: string | null;
	known_cause: string | null;
	container_image: string | null;
	compose_project: string | null;
	compose_service: string | null;
	scheduled?: ScheduledMatchDTO | null;
	possible_cause?: PossibleCause | null;
};

export type ActivityItemDTO = ActivitySession | (MaintenanceSpanDTO & { type: 'maintenance' }) | WakeActivityDTO;

// Liveness state for the in-process poll loop (web → probe pipeline).
// The shape predates the daemon→web merge and is still served at /api/daemon.
export type DaemonStatus = {
	online: boolean;
	last_seen_at: number | null;
	seconds_ago: number | null;
	sensor_failures?: ProbeSensorFailure[];
};

// One host-dependency check from the probe's startup preflight (#33).
export type CompatCheck = {
	name: string;
	required: string;
	found: string;
	status: 'ok' | 'warn' | 'fail';
	detail: string; // operator-facing message, already carries the remediation
};

// The probe's host-compatibility verdict.
//
// `ok: null` means no verdict yet — the poll loop hasn't completed a tick, or
// the probe predates #33. That must read as "unknown" and change nothing.
// `ok: false` means the probe is in diagnostic mode: up and answering /health,
// but recording nothing, so the dashboard has nothing truthful to show.
export type ProbeCompat = {
	ok: boolean | null;
	checks: CompatCheck[];
};

// State of the probe's connection to the TrueNAS middleware API (#230/#242).
// `unreachable` and `unauthenticated` are never collapsed: one is a reconnect
// the probe handles itself, the other needs a new key. An open string, so a
// state a newer probe reports falls through rather than crashing a render.
export type PlatformState = 'disabled' | 'connecting' | 'connected' | 'unreachable' | 'unauthenticated' | (string & {});

// What the probe last reported doing with the credential. `null` on the status
// below means no verdict yet — not a failure.
export type ProbePlatformSummary = {
	state: PlatformState;
	key_configured: boolean;
	auth_mechanism?: string;
	capabilities: string[];
	privilege?: PlatformPrivilege;
	key?: PlatformKey;
};

// What the NAS says about the key itself (#243). Absent whenever the probe
// could not ask — a key whose user lacks API_KEY_READ, or a release without
// api_key.query — which reads the same as a key that never expires.
export type PlatformKey = {
	// RFC 3339. Absent on a key with no expiry set.
	expires_at?: string;
	revoked?: boolean;
};

// What the key is allowed to do on the NAS, from the probe's auth.me read (#243).
export type PlatformPrivilege = {
	roles: string[];
	full_admin: boolean;
	account_attributes?: string[];
	account?: string;
	missing_required_roles?: string[];
	missing_optional_roles?: string[];
};

export type PlatformAuthMechanism = 'auto' | 'scram' | 'plain';

// The stored credential's shape. There is deliberately no key field: no server
// route returns one (#242).
export type PlatformCredentialInfo = {
	configured: true;
	host: string;
	username: string;
	tlsSkipVerify: boolean;
	mechanism: PlatformAuthMechanism;
	updatedAt: number;
	revision: number;
};

export type PlatformStatus = {
	credential: PlatformCredentialInfo | null;
	probe: ProbePlatformSummary | null;
};

// What PUT /api/platform/credential answers. `delivered` false is not a save
// failure — the poll loop replays the credential, so a probe that is down now
// picks it up on its own.
export type PlatformSaveResult = {
	ok: true;
	credential: PlatformCredentialInfo;
	privilege?: PlatformPrivilege;
	key?: PlatformKey;
	delivered: boolean;
	probe_error?: string;
};

// What a refused save carries back, so the form can name the missing role.
export type PlatformSaveRefusal = {
	error: string;
	code?: 'invalid' | 'unreachable' | 'auth_failed' | 'missing_role' | 'not_this_nas';
	privilege?: PlatformPrivilege;
};

// What DELETE /api/platform/credential answers. Here `delivered` false *is*
// load-bearing: core has forgotten the key, nothing replays the clear, and the
// probe goes on authenticating with it until it restarts.
export type PlatformClearResult = {
	ok: true;
	delivered: boolean;
	probe_error?: string;
};

// A daemon coverage session — one poll-loop lifetime. The timeline uses these to
// render real downtime as gaps instead of extending the last state across it.
// effective_end = ended_at ?? last_seen_at (graceful stop vs. hard kill).
export type Coverage = {
	id: number;
	started_at: number;
	last_seen_at: number;
	ended_at: number | null;
	effective_end: number;
};

// A pool membership interval. The timeline attributes each disk's state segments
// to the pool it was actually in at that time, so history doesn't retroactively
// move when a disk changes pools. left_at === null means currently active.
export type Membership = {
	id: number;
	disk_id: number;
	pool: string;
	device: string;
	joined_at: number;
	left_at: number | null;
};

export type Stats = {
	drives_spinning: number;
	drives_low_power: number;
	drives_sleeping: number;
	wakes_24h: number;
	wakes_7d: number;
	wakes_30d: number;
	top_waker_7d: { container_name: string; wake_count: number } | null;
};

// One aggregated wake cause for the dashboard's Wake Causes card.
export type WakeCause = {
	process: string;
	source: CauseSource | 'process';
	wakes: number;
	read_misses: number;
	likely_writers: number;
	txg_contributors: number;
	last_wake_at: number;
	last_wake_pool: string;
	// The identity behind most of this cause's wakes, and how many distinct ones
	// the row actually covers (#171). A cause is grouped by process *name*, which
	// several identities can share, so the panel qualifies itself when count > 1.
	identity_id: number | null;
	identity_count: number;
	// The listed name of that identity (#573): the process page to open. Null without one.
	group_name?: string | null;
};

export type WakeCauses = {
	rows: WakeCause[];
	total_wakes: number;
	attributed_wakes: number;
};

// Alerts (#116). Mirrors @spinwatch/shared's Alert; severity maps to the panel's
// tone. An alert is active while cleared_at is null, acknowledged once acked_at
// is set.
export type AlertSeverity = 'critical' | 'warn' | 'info';
export type AlertSurface = 'global' | 'inline';

export type Alert = {
	id: number;
	key: string;
	rule: string;
	severity: AlertSeverity;
	title: string;
	detail: string | null;
	context: Record<string, unknown> | null;
	// Absent from a server that predates subjects; treat that as global.
	disk_id?: number | null;
	pool?: string | null;
	surface?: AlertSurface;
	raised_at: number;
	updated_at: number;
	acked_at: number | null;
	cleared_at: number | null;
};

export type AlertsResponse = {
	alerts: Alert[];
	counts: { total: number; unacked: number };
};

export type { LogLine, LogsPage, LogService, LogLevelName, LogLevels, LogLevelSaveResult } from '@spinwatch/shared';

// Post-upgrade knowledge-base digest (#78). `empty` is the render gate: on the
// overwhelming majority of loads nothing changed and the card stays hidden.
export type KbDigestBucket = {
	identities: number;
	events: number;
};

export type KbDigest = {
	since: number;
	initialImport: boolean;
	runs: number;
	lastRunAt: number | null;
	identified: KbDigestBucket;
	reattributed: KbDigestBucket;
	lost: KbDigestBucket;
	guidanceUpdated: { programs: number; events: number };
	empty: boolean;
};

// Power tiers a newer drive database reclassified in stored history (#512).
export type TierNoticeDisk = {
	diskId: number;
	label: string | null;
	device: string | null;
	model: string | null;
	changes: { rawState: string; from: string; to: string; readings: number }[];
};

export type TierNotice = { since: number; empty: boolean; disks: TierNoticeDisk[] };

export type KbProgram = {
	id: string;
	label: string;
	category: string;
	expected: boolean;
	advice: string;
	docs_url: string | null;
};

// What the server says about something once identified (#182): a matched
// program, or a non-file cause found by a static id. One shape for both.
export type KbGuidance = KbProgram & { sources: string[] };

// ── Identity detail (#171) ──────────────────────────────────────────────────
// One row of attribution_identities: the /proc facts SpinWatch captured about a
// process, stored once and referenced by every session and wake it produced.
export type Identity = {
	id: number;
	identity_hash: string;
	raw_process: string; // comm as captured
	process: string; // enriched display name
	command_line: string;
	parent_process: string;
	container_id: string;
	container_name: string;
	// Container context (#172), resolved by the probe from the container's
	// Docker inspect. '' outside a container, and for one not run by compose.
	container_image: string;
	compose_project: string;
	compose_service: string;
	// Host-absolute cgroup (#176), e.g. `/system.slice/<unit>.service`. Empty when
	// there is no unit to name: unreadable and root-cgroup collapse to ''.
	cgroup_path: string;
	runtime: string;
	user_id: number | null;
	known_cause: string | null; // KB program id
	kb_fingerprint: string | null;
	first_seen: number;
	last_seen: number;
};

// One recorded change of verdict, newest first. Only transitions are stored, so
// an identity whose label never moved has an empty trail.
export type IdentityAuditEntry = {
	at: number;
	kb_fingerprint: string;
	old_cause: string | null;
	new_cause: string | null;
	matched_signature: string | null; // signature id within new_cause's program
	candidates: { id: string; specificity: number }[];
	rows_affected: number;
	trigger: string | null; // 'boot' | 'manual'
};

// One row of GET /api/identities: an identity with its lifetime totals.
export type IdentityListItem = {
	id: number;
	process: string;
	raw_process: string;
	container_name: string;
	compose_project: string;
	compose_service: string;
	first_seen: number;
	last_seen: number;
	wakes: number;
	sessions: number;
	reads: number;
	writes: number;
	pools: string[];
	program: { id: string; label: string } | null;
};

export type ProcessApp = { container_name: string; compose_project: string; compose_service: string };

// One row of GET /api/process-groups (#573): every identity listed under one name.
export type ProcessGroupItem = {
	name: string;
	members: number;
	raw_processes: string[];
	apps: ProcessApp[];
	first_seen: number;
	last_seen: number;
	wakes: number;
	sessions: number;
	reads: number;
	writes: number;
	pools: string[];
	programs: { id: string; label: string }[];
};

export type ProcessGroupMember = IdentityListItem & {
	command_line: string;
	user_id: number | null;
	cgroup_path: string;
};

export type ProcessGroupDetail = {
	name: string;
	activity: IdentityActivity;
	programs: KbGuidance[];
	stale_causes: string[];
	members: ProcessGroupMember[];
};

export type IdentityActivity = {
	sessions: number;
	wakes: number;
	reads: number;
	writes: number;
	pools: string[];
	firstActivityAt: number | null;
	lastActivityAt: number | null;
};

// Times in epoch seconds. Open sessions carry the last observation separately.
export type IdentityEvent = {
	id: number;
	pool: string;
	dataset: string | null;
	startedAt: number;
	endedAt: number | null;
	lastActivityAt?: number;
	activeSeconds: number;
	readCount: number;
	writeCount: number;
	wokeDisk: boolean;
	identityId: number;
};

// A cause with no process behind it (#210). Same page, different template.
export type { CauseSource };

export type CauseEvent = {
	id: number;
	pool: string | null;
	startedAt: number;
	endedAt: number | null;
	wokeDisk: boolean;
	confidence: string | null;
	detail: string | null;
};

export type CauseDetail = {
	source: CauseSource;
	name: string;
	// Spans the probe watched, or the wake windows it was blamed for.
	kind: 'maintenance' | 'attribution';
	operation: string | null;
	activity: {
		events: number;
		wakes: number;
		pools: string[];
		firstActivityAt: number | null;
		lastActivityAt: number | null;
	};
	events: CauseEvent[];
	// Absent from a server predating #182.
	guidance?: KbGuidance | null;
};

export type IdentityDetail = {
	session_power?: { id: number; state: 'already_awake' | 'no_disk_reads' };
	identity: Identity;
	// Resolved from the knowledge base at request time, never stored. Null both
	// when nothing matched and when the stored id has left the registry.
	program: KbGuidance | null;
	// Set only in that second case: a cause we no longer recognise.
	stale_cause: string | null;
	// Identities listed under this one's name, itself included (#573).
	group_size?: number;
	// Datasets its retained sessions and wake causes touched, most recent first, at most 10.
	datasets?: string[];
	audit: IdentityAuditEntry[];
	activity: IdentityActivity;
};

export type SystemInfo = {
	hostname: string;
	os_version: string | null;
	truenas_version?: string;
	app_version: string;
	app_commit: string;
};

// A DB-backed API token, as listed on the Settings page. The secret itself is
// never returned here — only its non-secret display `prefix`.
export type ApiKey = {
	id: number;
	name: string;
	// 'read' is GET only (#496).
	access: 'read' | 'write';
	prefix: string;
	created_at: number;
	last_used_at: number | null;
};

// Creating a key returns the full plaintext token exactly once; it is shown to
// the user then and never retrievable again.
export type CreatedApiKey = ApiKey & { token: string };
