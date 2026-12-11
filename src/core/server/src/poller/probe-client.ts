import type { CaptureDrainSummary, CaptureHookState, EnhancedTracingEffective } from '@spinwatch/shared';
// HTTP client for the spinwatch-probe.
//
// Two transports are supported:
//   - Unix socket (preferred for in-container deployment) via PROBE_SOCKET
//   - TCP        (debug / cross-host) via PROBE_TCP_URL + optional PROBE_API_KEY
//
// All endpoints are best-effort: callers should tolerate transient failures
// and not crash the loop on a single error.

import type { ManagedPlan, PoolAccess, ProbeSensorFailure, RemedyActionResult, Transport } from '@spinwatch/shared';

export type Drive = {
	device: string;
	pool?: string;
	model: string;
	serial: string;
	state: string;
	checked_at?: number; // Unix milliseconds of a reliable power observation
	// Absent from a probe predating #356. Only `ata` drives have a power state.
	transport?: Transport;
	// TrueNAS' HDD Standby setting: "ALWAYS ON" or minutes as a string ("30").
	// Configured intent, never evidence the drive sleeps.
	hdd_standby?: string;
	// TrueNAS' APM level: "DISABLED" or a level, verbatim. Configured intent.
	adv_power_mgmt?: string;
	// Absent until the probe has read the drive while active (#238, #416).
	epc?: EpcTimers;
};

export type EpcTimer = { enabled: boolean; ms: number };

// A state absent from the object is one the drive does not report at all.
// `retired`: the probe stopped reading after repeated failures until it restarts,
// and then carries no timers once its last reading aged out (#416).
export type EpcTimers = {
	status?: 'ok' | 'retired';
	read_at?: number;
	supported?: boolean;
	idle_a?: EpcTimer;
	idle_b?: EpcTimer;
	idle_c?: EpcTimer;
	standby_y?: EpcTimer;
	standby_z?: EpcTimer;
};

export type ProbeEvent = {
	process: string;
	pid: number;
	container_id?: string;
	container_name?: string;
	path: string;
	op?: 'read' | 'write'; // absent on probes that predate op tagging
	at: string; // RFC3339 timestamp from Go time.Time
	// Enrichment signals (#53) — all optional/best-effort, absent on older probes.
	command_line?: string;
	// argv[0] verbatim (#207). command_line joins argv with spaces, so an
	// executable path containing a space is unrecoverable from it alone.
	executable?: string;
	parent_pid?: number;
	parent_process?: string;
	user_id?: number;
	cgroup_path?: string;
	runtime?: string;
	// Container context (#172) — image and compose identity, resolved by the
	// probe from the same Docker inspect call as container_name. Absent on older
	// probes, and on containers not managed by compose.
	container_image?: string;
	compose_project?: string;
	compose_service?: string;
};

// One leaf device in a pool's config block, from GET /pools (#209).
//
// `device` is a real path because the probe runs `zpool status -LP`; it is
// usually a *partition* (/dev/sda1), so callers map it to its whole disk before
// joining to a drive record. `state` is zpool's own vocabulary, passed through
// rather than mapped so an unfamiliar state still reaches the user.
export type Vdev = {
	device: string;
	state: string;
	read: number;
	write: number;
	cksum: number;
	note?: string;
	// Absent from a probe predating #310: data to the peer check and SSD count,
	// unknown to the role chip.
	class?: VdevClass;
	// The top-level vdev ("raidz2-0"), '' for a single-disk vdev, and whether the
	// disk spins (#310). Absent from an older probe.
	group?: string;
	rotational?: boolean;
};

// The config-block section a leaf sits in (#310). A spare is sent only when
// broken; an idle or in-use one is not.
export type VdevClass = 'data' | 'log' | 'cache' | 'spare' | 'special' | 'dedup';

// One pool's zpool state, from GET /pools (#126). `health` is the state string
// as zpool reports it: ONLINE, DEGRADED, FAULTED, OFFLINE, UNAVAIL, REMOVED.
//
// `vdevs` (#209) is what lets a consumer name the drive in trouble: `health`
// alone cannot, and a pool rebuilding after a fault reads ONLINE, so health on
// its own reports nothing wrong at exactly the moment something is. Absent on
// responses from a probe predating #209 — treat as an empty list, not an error.
export type PoolHealth = {
	name: string;
	health: string;
	status_text?: string;
	errors_text?: string;
	vdevs?: Vdev[];
	// Absent when the probe could not read it, or predates it.
	has_zvols?: boolean;
};

// One host-dependency check from the probe's startup preflight (#33).
export type CompatCheck = {
	name: string; // "zfs", "fanotify", "capabilities", …
	required: string; // ">=2.3.0", "present", "CAP_SYS_ADMIN + CAP_SYS_RAWIO"
	found: string; // "2.2.2", "", "denied"
	status: 'ok' | 'warn' | 'fail';
	detail: string; // operator-facing message with a remediation
};

// State of the probe's connection to the TrueNAS middleware API (#230).
// `unreachable` and `unauthenticated` are never collapsed: one is a transient
// reconnect the probe handles itself, the other needs a new key from setup.
// An open string, not a union, so a newer probe reporting a state this build
// has no copy for falls through rather than crashing a render.
export type PlatformState = 'disabled' | 'connecting' | 'connected' | 'unreachable' | 'unauthenticated' | (string & {});

// The platform verdict from GET /info: what the transport can do, without the
// detail that names a host. Absent on a probe with no transport at all, which
// is not the same as one reporting `disabled` (no credential yet).
export type ProbePlatformSummary = {
	state: PlatformState;
	key_configured: boolean;
	auth_mechanism?: string; // what the API-key login negotiated: 'scram' | 'plain'
	// Methods this NAS was observed to support. What a caller branches on —
	// never a release string (#233).
	capabilities: string[];
	privilege?: ProbePlatformPrivilege;
	key?: ProbePlatformKey;
};

// The full platform state from GET /diagnostics. `last_error` and `uri` are why
// this is not on /info. The API key is never in either.
//
// `capabilities` is keyed here rather than the summary's list, because this is
// where the difference matters: 'unknown' means nothing was observed, which is
// not the same as 'unavailable' — observing absence.
export type ProbePlatformStatus = {
	state: PlatformState;
	key_configured: boolean;
	auth_mechanism?: string;
	uri?: string;
	username?: string;
	tls_skip_verify: boolean;
	last_error?: string;
	last_connected?: string;
	reconnect_attempts: number;
	capabilities?: Record<string, 'available' | 'unavailable' | 'unknown' | (string & {})>;
};

// Body of PUT /platform/credential (#242) — the one request in this client that
// carries a secret. Snake_case because it is the probe's wire shape, not ours.
export type ProbePlatformCredential = {
	host: string;
	username: string;
	api_key: string;
	tls_skip_verify: boolean;
	auth_mechanism: string;
};

// The write key lent for one remedy action (#430), in the probe's wire shape.
export type ProbeRemedyCredential = ProbePlatformCredential;

export type ProbeRemedyRequest = {
	action: 'apply' | 'undo';
	plan: ManagedPlan;
	plan_fingerprint: string;
	credential: ProbeRemedyCredential;
	recorded: { init_ids: number[]; cron_ids: number[] };
};

// Login, the creates, and up to a minute waiting on the first cron run.
const REMEDY_ACTION_TIMEOUT_MS = 150_000;

// What POST /platform/credential/validate says about a candidate key (#243).
export type ProbePlatformVerdict = {
	host_id?: string;
	version?: string;
	ok: boolean;
	code: 'ok' | 'invalid' | 'unreachable' | 'auth_failed' | 'missing_role';
	message: string;
	privilege?: ProbePlatformPrivilege;
	key?: ProbePlatformKey;
};

// What the key is allowed to do, from auth.me (#243). Full admin is advised
// against, never refused; a missing required role is refused.
export type ProbePlatformPrivilege = {
	roles: string[];
	full_admin: boolean;
	account_attributes?: string[];
	account?: string;
	missing_required_roles?: string[];
	missing_optional_roles?: string[];
};

// What the NAS says about the credential itself, from api_key.query (#243).
// Absent whenever the probe could not ask — a key without API_KEY_READ, or a
// release without the method — which reads the same as a key that never
// expires: no warning.
export type ProbePlatformKey = {
	// RFC 3339. Absent on a key with no expiry set.
	expires_at?: string;
	revoked?: boolean;
};

// The full preflight report from GET /diagnostics. `ok` is false when a core
// dependency failed, which means the probe is in diagnostic mode: it is up and
// answering, but its functional endpoints return 503.
export type ProbeDiagnostics = {
	ok: boolean;
	checks: CompatCheck[];
	// Absent on probes predating the middleware transport.
	platform?: ProbePlatformStatus;
};

// One placement finding from GET /info (#130): something on a monitored pool
// that is written continuously by construction — the Docker data-root, the
// TrueNAS system dataset, the apps dataset. `kind` is an open string, not a
// union: a newer probe reporting a kind this build has no copy for must fall
// through to the generic wording rather than crash a rule pass.
export type PlacementFact = {
	kind: string;
	pool: string;
	dataset: string;
	// The mountpoint, optional for the same reason `kind` is an open string: the
	// dataset is what makes the finding actionable, so a probe that omits the
	// path must cost the reader the parenthetical, not the whole finding.
	path?: string;
	// How the probe established it: `platform` is TrueNAS' own configuration,
	// anything else (including absent, from a probe predating #225) is inferred
	// from the host mount table. Only the former can be graded as configuration
	// rather than inference (#225).
	source?: string;
	// Platform-sourced system_dataset only: whether the hosting pool was chosen
	// rather than defaulted onto.
	pool_set?: boolean;
};

// GET /platform/attachments (#235). A probe that cannot look answers 404, not
// an empty list — core retires stored attachments on the latter.
export type ProbeDatasetAttachments = {
	datasets: {
		dataset: string;
		path?: string;
		attachments: { type: string; service?: string; names: string[] }[];
	}[];
	// Every dataset the sweep looked at, not only those with findings: core
	// retires by absence, and an exported pool leaves a smaller mount table
	// rather than an empty one, so `datasets` alone cannot bound that absence.
	swept?: string[];
	// Unix seconds the probe swept at. Its cache outlives an outage, so this, not
	// the time core fetched it, is how fresh the answer is (#401).
	swept_at?: number;
};

// The bootstrap/capability handshake from GET /info (#88). Everything here used
// to ride on /health; it moved so that /health — the one auth-exempt route —
// discloses nothing but "the process is up".
export type ProbeInfo = {
	capture?: {
		backend: 'ebpf' | 'fanotify';
		txg_writers?: boolean;
		reason?: string;
		verdict?: 'ok' | 'partial' | 'failed';
		missing_hooks?: string[];
	};
	enhanced_tracing?: EnhancedTracingEffective & { requested: boolean };
	watch_paths: string[];
	mount_table?: Record<string, string>; // mountpoint → ZFS dataset
	monitored_devices: string[];
	// Continuously-written data the probe found on a monitored pool (#130).
	// Absent on probes predating it — which is not the same as an empty array:
	// absent means "cannot report", empty means "looked, found nothing", and
	// only the second is safe to act on.
	placement?: PlacementFact[];
	// Preflight verdict, and deliberately only the verdict — the check detail
	// lives on /diagnostics. `warn` marks a report that passes but is degraded,
	// which is what tells the loop a passing verdict is still worth fetching in
	// full. Absent on probes predating #33, which must read as "no verdict", not
	// "bad".
	compat?: { ok: boolean; warn?: boolean };
	// Middleware transport verdict (#230). Absent on probes predating it.
	platform?: ProbePlatformSummary;
	// Pool membership from disk.query (#231). `pending` is the probe's own gate:
	// true while its functional endpoints answer 503 "discovery pending".
	discovery?: { last_refresh?: string; stale: boolean; error?: string; pending?: boolean };
	// Absent when the probe cannot compare the host's datasets with its own.
	pool_access?: PoolAccess[];
	// The per-tick power command; absent on a probe predating #414's light poll.
	power_poll?: string;
	// The probe's running log level and the one LOG_LEVEL gave it (#400).
	log_level: string;
	log_level_boot: string;
	// Whether the SATA temperature driver is loaded (#427); absent when unreadable.
	drivetemp_loaded?: boolean;
	sensor_failures?: ProbeSensorFailure[];
};

// Event-buffer counters from GET /metrics (#88). Nothing in the poll loop reads
// these today — they exist for operators and for whatever surfaces them next.
export type ProbeMetrics = {
	event_buffer_size: number;
	event_buffer_capacity: number;
	dropped_events: number; // events evicted before any drain read them
};

// DrainResult is the envelope returned by /events/drain: the events newer than
// the requested cursor, the next cursor to pass, and the lifetime drop count.
export type DrainResult = {
	events: ProbeEvent[];
	next_seq: number;
	dropped: number;
};

export type IoCaptureProcess = {
	pid: number;
	start: string;
	comm: string;
	cgroup_id?: string;
	cgroup_path?: string;
	container_id?: string;
	container?: string;
	container_image?: string;
	compose_project?: string;
	compose_service?: string;
	cmdline?: string;
	kernel_thread?: boolean;
};

export type IoCaptureRow = {
	kind: 'activity' | 'disk_read' | 'txg_sync' | 'txg_writer';
	pool: string;
	dataset?: string;
	first_ms: number;
	last_ms: number;
	proc?: IoCaptureProcess;
	op?: 'read' | 'write';
	txg?: number;
	mono_us?: number; // txg_sync only: spa_sync's CLOCK_MONOTONIC entry
	verified?: boolean;
	count?: number;
};

export type CaptureStream = 'activity' | 'disk_reads' | 'txg_syncs' | 'execs' | 'txg_writers' | 'bytes';

// A gap without a recognised `stream` lost every stream; one without `pool`, every pool.
export type IoCaptureGap = {
	from_ms: number;
	to_ms: number;
	stream?: CaptureStream | (string & {});
	reason?: 'inactive';
	pool?: string;
};

export type IoCaptureResult = {
	rows: IoCaptureRow[];
	// Writer rows are complete, outside writer gaps, for syncs that began by this time.
	writers_settled_ms?: number;
	next_seq: number;
	cursor_reset?: boolean;
	dropped: number;
	from_ms: number;
	through_ms: number;
	gaps: IoCaptureGap[];
};

export type IoHealth = {
	backend: 'ebpf' | 'fanotify';
	reason?: string;
	hooks: { hook: string; state: CaptureHookState }[];
	summaries: CaptureDrainSummary[];
	next_seq: number;
	reset?: boolean;
};

// ZfsActivity is one observation of a ZFS maintenance task running on a pool.
export type ZfsActivity = {
	pool: string;
	// Widened with rebuild/initialize/expand in #210. Left open-ended rather than
	// closed: the probe passes zpool's own vocabulary through, and a kind added
	// upstream should reach the timeline as itself rather than be dropped by a
	// union this side forgot to update.
	kind: string;
	at: string; // RFC3339
};

// One run of snapshot creations or destructions on a pool (#338), collapsed by
// the probe: a recursive snapshot or a retention prune posts one zevent per dataset.
export type ZfsSnapshotBatch = {
	pool: string;
	op: 'create' | 'destroy';
	dataset: string; // deepest dataset holding every snapshot in the batch
	names: string[]; // distinct snapshot names (after the @), capped
	count: number;
	start: string; // RFC3339
	end: string; // RFC3339
};

// One committed txg that wrote to disk; ndirty is 0 for a sync task (#542).
export type TxgSample = {
	pool: string;
	txg: number;
	birth_ms?: number;
	ndirty: number; // bytes of dirty data the txg flushed
	nwritten: number; // bytes written committing it
	at: string; // RFC3339 (wall-clock sample time, not the txg's monotonic birth)
};

// Each asked sync answered by the kstat row whose sync window holds its stamp: an
// asked txg in neither list is not known. Absent on a probe older than the route.
export type TxgOutcomes = { pool: string; written: TxgSample[]; idle: number[] };
export type TxgSyncStamp = { txg: number; mono_us: number };

// One device's completed platter I/O across a wake window (#301). `device` is a
// kernel name (`sdd`), whole disks only.
export type DiskStatsWindow = {
	device: string;
	// The samples that bracketed the request, never the bounds asked for.
	from: string; // RFC3339
	to: string; // RFC3339
	delta: DiskStatsDelta;
};

// One SMB session from the probe's `smbstatus -j` sample (#239). `machine` is
// remote_machine, the bare IP for a client on port 445; addresses carry the port.
export type SmbSession = {
	session_id: string;
	username?: string;
	machine?: string;
	addresses?: string[];
};

export type DiskStatsDelta = {
	reads_completed: number;
	sectors_read: number;
	writes_completed: number;
	sectors_written: number;
	io_ticks: number;
	// Counters went backwards; the zero delta beside it is not a measurement.
	reset: boolean;
};

// JournalEntry is one host-daemon journal record correlated to a wake window
// (cron, middlewared, zed, smbd, …) — a wake source with no userspace file op.
export type JournalEntry = {
	at: string; // RFC3339
	unit: string; // systemd unit, e.g. "middlewared.service"
	comm: string; // process name (falls back to syslog identifier)
	pid: number;
	message: string;
};

export type ProbeClientOptions =
	| { socket: string; tcpUrl?: never; apiKey?: never; timeoutMs?: number }
	| { socket?: never; tcpUrl: string; apiKey?: string; timeoutMs?: number };

// Carries the status so a caller can tell a probe that has no such route from
// one that could not answer right now — the two mean different things to a
// rule that retires stored state by absence (#235).
export class ProbeHttpError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly body = '',
	) {
		super(message);
		this.name = 'ProbeHttpError';
	}
}

export class ProbeClient {
	private readonly socket?: string;
	private readonly tcpUrl?: string;
	private readonly apiKey?: string;
	private readonly timeoutMs: number;

	constructor(opts: ProbeClientOptions) {
		this.socket = opts.socket;
		this.tcpUrl = opts.tcpUrl;
		this.apiKey = opts.apiKey;
		this.timeoutMs = opts.timeoutMs ?? 5_000;
	}

	describe(): string {
		return this.socket ? `unix:${this.socket}` : `tcp:${this.tcpUrl}`;
	}

	// epcMaxAgeSeconds bounds how stale the probe's cached EPC timers may be
	// before it schedules a background re-read (#238). It rides on the request
	// because the setting lives here, in the config table — the probe holds no
	// copy, so a change takes effect on the next poll with nothing to push and
	// no probe restart. Omitted, the probe takes its own default.
	// excludePools (#143) rides the same way; an older probe ignores it.
	async drives(signal?: AbortSignal, epcMaxAgeSeconds?: number, excludePools: string[] = []): Promise<Drive[]> {
		const query = new URLSearchParams();
		if (epcMaxAgeSeconds !== undefined) query.set('epc_max_age', String(epcMaxAgeSeconds));
		if (excludePools.length > 0) query.set('exclude_pools', excludePools.join(','));
		return this.getList<Drive>('/drives', query.size > 0 ? query : undefined, signal);
	}

	// Pool health as zpool reports it (ONLINE, DEGRADED, …). Pools whose status
	// the probe couldn't read are omitted (#126).
	async pools(signal?: AbortSignal): Promise<PoolHealth[]> {
		return this.getList<PoolHealth>('/pools', undefined, signal);
	}

	// Liveness only: a bare 200 with no body (#88). Used for readiness waiting,
	// never for data — everything it used to carry is on info().
	async health(signal?: AbortSignal): Promise<void> {
		await this.getVoid('/health', signal);
	}

	// Bootstrap handshake: watch paths, mount table, monitored devices, and the
	// preflight verdict. This is what the poll loop stamps contact from — the
	// probe keeps serving it in diagnostic mode for exactly that reason.
	async info(signal?: AbortSignal): Promise<ProbeInfo> {
		return this.get<ProbeInfo>('/info', undefined, signal);
	}

	// Its own route rather than a field on /info: the sweep is a call per dataset
	// behind a ten-minute cache, and /info is what stamps probe contact (#235).
	async datasetAttachments(signal?: AbortSignal): Promise<ProbeDatasetAttachments> {
		return this.get<ProbeDatasetAttachments>('/platform/attachments', undefined, signal);
	}

	// GET /platform/tagged (#427): init scripts and cron jobs whose tag starts with
	// prefix. Validated by readTaggedEntries rather than typed here.
	async taggedEntries(prefix: string, signal?: AbortSignal): Promise<unknown> {
		return this.get<unknown>('/platform/tagged', new URLSearchParams({ prefix }), signal);
	}

	// GET /platform/schedules (#236). Same 404/503 contract as attachments;
	// validated by readRegistry rather than typed here.
	async scheduledTasks(signal?: AbortSignal): Promise<unknown> {
		return this.get<unknown>('/platform/schedules', undefined, signal);
	}

	// GET /zfs/atime (#77), stored raw and read back by readAtimeFacts. 404 means this probe
	// cannot read it; 503 means it has not yet.
	async datasetAtime(signal?: AbortSignal): Promise<unknown> {
		return this.get<unknown>('/zfs/atime', undefined, signal);
	}

	// GET /platform/jobs (#237), validated by readJobs.
	async middlewareJobs(sinceUnix: number, signal?: AbortSignal): Promise<unknown> {
		return this.get<unknown>('/platform/jobs', new URLSearchParams({ since: String(sinceUnix) }), signal);
	}

	async metrics(signal?: AbortSignal): Promise<ProbeMetrics> {
		return this.get<ProbeMetrics>('/metrics', undefined, signal);
	}

	// Full preflight report. Carries host binary names, versions and command
	// stderr, so it stays separate from the verdict on /info. Only worth fetching
	// when /info says compat.ok is false.
	async diagnostics(signal?: AbortSignal): Promise<ProbeDiagnostics> {
		return this.get<ProbeDiagnostics>('/diagnostics', undefined, signal);
	}

	async eventsQuery(
		wokenAtUnix: number,
		windowSeconds: number,
		paths: string[],
		signal?: AbortSignal,
	): Promise<ProbeEvent[]> {
		const params = new URLSearchParams();
		params.set('woken_at', String(wokenAtUnix));
		params.set('window_seconds', String(windowSeconds));
		for (const p of paths) params.append('paths', p);
		return this.getList<ProbeEvent>('/events/query', params, signal);
	}

	// eventsDrain reads buffered events with seq greater than sinceSeq, for
	// wake-independent continuous attribution. The caller persists next_seq and
	// passes it on the following call so events are read exactly once. `paths`
	// constrains results to the watch list (same guard as /events/query).
	async eventsDrain(sinceSeq: number, paths: string[], signal?: AbortSignal): Promise<DrainResult> {
		const params = new URLSearchParams();
		params.set('since_seq', String(sinceSeq));
		for (const p of paths) params.append('paths', p);
		return this.get<DrainResult>('/events/drain', params, signal);
	}

	ioQuery(
		from: number,
		to: number,
		signal?: AbortSignal,
		writers?: { from: number; to: number },
	): Promise<IoCaptureResult> {
		const params = new URLSearchParams({ from: String(from), to: String(to) });
		if (writers) {
			params.set('writer_from', String(writers.from));
			params.set('writer_to', String(writers.to));
		}
		return this.get<IoCaptureResult>('/io/query', params, signal);
	}

	ioDrain(sinceSeq: number, signal?: AbortSignal): Promise<IoCaptureResult> {
		return this.get<IoCaptureResult>('/io/drain', new URLSearchParams({ since_seq: String(sinceSeq) }), signal);
	}

	ioHealth(since: number, signal?: AbortSignal): Promise<IoHealth> {
		return this.get<IoHealth>('/io/health', new URLSearchParams({ since: String(since) }), signal);
	}

	async zfsActivity(
		wokenAtUnix: number,
		windowSeconds: number,
		pool: string | null,
		signal?: AbortSignal,
	): Promise<ZfsActivity[]> {
		const params = new URLSearchParams();
		params.set('woken_at', String(wokenAtUnix));
		params.set('window_seconds', String(windowSeconds));
		if (pool) params.set('pool', pool);
		return this.getList<ZfsActivity>('/zfs/activity', params, signal);
	}

	// zfsTxgs asks the probe for committed ZFS txg syncs that wrote to disk
	// in the wake window for a pool. Pool-scoped, like zfsActivity.
	async zfsTxgs(
		wokenAtUnix: number,
		windowSeconds: number,
		pool: string | null,
		signal?: AbortSignal,
	): Promise<TxgSample[]> {
		const params = new URLSearchParams();
		params.set('woken_at', String(wokenAtUnix));
		params.set('window_seconds', String(windowSeconds));
		if (pool) params.set('pool', pool);
		return this.getList<TxgSample>('/zfs/txgs', params, signal);
	}

	// A probe that predates the route answers 404: nothing is known.
	async zfsTxgOutcomes(pool: string, syncs: TxgSyncStamp[], signal?: AbortSignal): Promise<TxgOutcomes | null> {
		const params = new URLSearchParams({ pool, syncs: syncs.map(s => `${s.txg}:${s.mono_us}`).join(',') });
		try {
			return await this.get<TxgOutcomes>('/zfs/txgs/outcomes', params, signal);
		} catch (e) {
			if (e instanceof ProbeHttpError && e.status === 404) return null;
			throw e;
		}
	}

	// A probe that predates the route answers 404, which reads as no snapshots.
	async zfsSnapshots(
		wokenAtUnix: number,
		windowSeconds: number,
		pool: string,
		signal?: AbortSignal,
	): Promise<ZfsSnapshotBatch[]> {
		const params = new URLSearchParams();
		params.set('woken_at', String(wokenAtUnix));
		params.set('window_seconds', String(windowSeconds));
		params.set('pool', pool);
		try {
			return await this.getList<ZfsSnapshotBatch>('/zfs/snapshots', params, signal);
		} catch (e) {
			if (e instanceof ProbeHttpError && e.status === 404) return [];
			throw e;
		}
	}

	// Host-wide, not pool-scoped. A device omitted from the answer had no pair of
	// samples bracketing the window — distinct from one that did no I/O.
	// `purpose: 'timeline'` marks the per-minute recorder's call, which the probe logs at Debug.
	async diskStats(
		wokenAtUnix: number,
		windowSeconds: number,
		signal?: AbortSignal,
		purpose?: 'timeline',
	): Promise<DiskStatsWindow[]> {
		const params = new URLSearchParams();
		params.set('woken_at', String(wokenAtUnix));
		params.set('window_seconds', String(windowSeconds));
		if (purpose) params.set('purpose', purpose);
		return this.getList<DiskStatsWindow>('/diskstats/query', params, signal);
	}

	// Unwindowed: who is connected at the moment of the call. A 503 is a failed
	// sample, distinct from an empty list.
	async smbSessions(signal?: AbortSignal): Promise<SmbSession[]> {
		return this.getList<SmbSession>('/smb/sessions', undefined, signal);
	}

	// journalEntries asks the probe for host-daemon journal lines in the wake
	// window. Host-wide (not pool-scoped): journald has no notion of a ZFS pool.
	async journalEntries(wokenAtUnix: number, windowSeconds: number, signal?: AbortSignal): Promise<JournalEntry[]> {
		const params = new URLSearchParams();
		params.set('woken_at', String(wokenAtUnix));
		params.set('window_seconds', String(windowSeconds));
		return this.getList<JournalEntry>('/journal/query', params, signal);
	}

	async setEnhancedTracing(enabled: boolean, signal?: AbortSignal): Promise<void> {
		await this.post('/enhanced-tracing', new URLSearchParams({ enabled: String(enabled) }), signal);
	}

	async setLogLevel(level: string, signal?: AbortSignal): Promise<void> {
		await this.post('/loglevel', new URLSearchParams({ level }), signal);
	}

	async sleep(device: string, signal?: AbortSignal): Promise<void> {
		await this.post('/sleep', new URLSearchParams({ device }), signal);
	}

	// Installs the TrueNAS API key core holds, without a probe restart (#242).
	// Write-only: the probe exposes no matching read, so this is the only
	// direction the key ever travels.
	async putPlatformCredential(cred: ProbePlatformCredential, signal?: AbortSignal): Promise<void> {
		await this.put('/platform/credential', cred, signal);
	}

	// The managed path (#430): the write key rides this one request and nowhere
	// else. The probe answers 200 for every outcome it reached, 409 when busy.
	async remedyAction(body: ProbeRemedyRequest, signal?: AbortSignal): Promise<RemedyActionResult> {
		try {
			const resp = await this.request('/remedies/action', {
				method: 'POST',
				signal,
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
				timeoutMs: REMEDY_ACTION_TIMEOUT_MS,
			});
			return (await resp.json()) as RemedyActionResult;
		} catch (e) {
			if (e instanceof ProbeHttpError && e.status === 409) return JSON.parse(e.body) as RemedyActionResult;
			throw e;
		}
	}

	async validateRemedyCredential(cred: ProbeRemedyCredential, signal?: AbortSignal): Promise<RemedyActionResult> {
		const resp = await this.request('/remedies/credential/validate', {
			method: 'POST',
			signal,
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(cred),
			timeoutMs: REMEDY_ACTION_TIMEOUT_MS,
		});
		return (await resp.json()) as RemedyActionResult;
	}

	// Answers for a candidate key without installing it (#243).
	async validatePlatformCredential(cred: ProbePlatformCredential, signal?: AbortSignal): Promise<ProbePlatformVerdict> {
		const resp = await this.request('/platform/credential/validate', {
			method: 'POST',
			signal,
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(cred),
		});
		return (await resp.json()) as ProbePlatformVerdict;
	}

	// getList is get() for endpoints that return a JSON array. Go marshals an
	// empty slice as `null` rather than `[]` whenever the slice is nil, so every
	// list endpoint can answer `null` on a zero-match query. Normalising here
	// keeps that off the callers and makes the declared `T[]` return types true —
	// the alternative is every consumer null-checking a value typed non-nullable.
	private async getList<T>(path: string, query?: URLSearchParams, signal?: AbortSignal): Promise<T[]> {
		return (await this.get<T[] | null>(path, query, signal)) ?? [];
	}

	// getVoid is get() for endpoints whose body carries nothing — currently just
	// /health, which is a bare 200 (#88). Parsing it as JSON would throw on the
	// empty body and turn a healthy probe into an unreachable one.
	private async getVoid(path: string, signal?: AbortSignal): Promise<void> {
		await this.request(path, { signal });
	}

	private async get<T>(path: string, query?: URLSearchParams, signal?: AbortSignal): Promise<T> {
		const resp = await this.request(path, { query, signal });
		return (await resp.json()) as T;
	}

	private async post(path: string, query?: URLSearchParams, signal?: AbortSignal): Promise<void> {
		await this.request(path, { method: 'POST', query, signal });
	}

	// put sends a JSON body. Its errors carry the probe's *response*, never the
	// request — the only caller sends the TrueNAS API key (#242), and the probe
	// deliberately does not echo it back.
	private async put(path: string, body: unknown, signal?: AbortSignal): Promise<void> {
		await this.request(path, {
			method: 'PUT',
			signal,
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		});
	}

	// The one place the transport is decided: Unix socket vs TCP, the per-call
	// timeout, the caller's cancellation, and turning a non-2xx into an Error
	// that names the endpoint. Every public method routes through it.
	private async request(
		path: string,
		opts: {
			method?: string;
			query?: URLSearchParams;
			signal?: AbortSignal;
			headers?: Record<string, string>;
			body?: string;
			timeoutMs?: number;
		},
	): Promise<Response> {
		const q = opts.query?.toString() ? `?${opts.query.toString()}` : '';
		const url = this.socket ? `http://unix${path}${q}` : `${this.tcpUrl}${path}${q}`;

		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? this.timeoutMs);
		const onAbort = () => ac.abort();
		opts.signal?.addEventListener('abort', onAbort, { once: true });

		try {
			const headers: Record<string, string> = { ...opts.headers };
			if (this.tcpUrl && this.apiKey) headers['X-API-Key'] = this.apiKey;

			const init: RequestInit & { unix?: string } = { signal: ac.signal };
			if (opts.method) init.method = opts.method;
			if (opts.body !== undefined) init.body = opts.body;
			if (Object.keys(headers).length > 0) init.headers = headers;
			if (this.socket) init.unix = this.socket;

			// @ts-ignore — Bun-specific unix socket option on fetch init
			const resp = await fetch(url, init);
			if (!resp.ok) {
				const body = await resp.text().catch(() => '');
				throw new ProbeHttpError(
					`probe ${path}: status ${resp.status}${body ? `: ${body.trim()}` : ''}`,
					resp.status,
					body.trim(),
				);
			}
			// Read the body under the same timer: clearing it at headers lets a stalled body hang the poll loop.
			return new Response(await resp.arrayBuffer(), { status: resp.status, headers: resp.headers });
		} finally {
			clearTimeout(timer);
			opts.signal?.removeEventListener('abort', onAbort);
		}
	}
}

// fromEnv constructs a ProbeClient from PROBE_SOCKET or PROBE_TCP_URL+PROBE_API_KEY.
// Returns null if neither is configured (caller decides whether to error or skip).
export function probeClientFromEnv(env: NodeJS.ProcessEnv = process.env): ProbeClient | null {
	if (env.PROBE_SOCKET) {
		return new ProbeClient({ socket: env.PROBE_SOCKET });
	}
	if (env.PROBE_TCP_URL) {
		return new ProbeClient({ tcpUrl: env.PROBE_TCP_URL, apiKey: env.PROBE_API_KEY });
	}
	return null;
}
