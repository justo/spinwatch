export type Tier = 'spinning' | 'low_power' | 'sleep';

// Which sensor produced a wake attribution. 'file' is a userspace file op
// (fanotify); the rest are non-file causes — ZFS maintenance, a ZFS txg flush,
// or host-daemon activity from the journal.
export type AttributionSource = 'file' | 'zfs' | 'txg' | 'journal';

export type Disk = {
	id: number;
	device: string;
	label: string | null;
	pool: string | null;
	model: string | null;
	serial: string | null;
	spec_id: string | null;
	current_raw_state: string | null; // e.g. "IDLE_B", "STANDBY_Z"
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
	current_tier: Tier | null; // "spinning" | "low_power" | "sleep"
	last_state_change: number | null;
	wake_count_today: number;
	wake_count_7d: number;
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
	attribution_confidence: 'high' | 'medium' | 'low' | 'unknown' | null;
	// Identity behind the primary attribution (#171). Null on pre-identity wakes
	// and on non-file causes, which capture no /proc facts to normalise.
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
	identity_id: number | null;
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
};

export type ActivitySession = {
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
	// Joined from the session's attribution identity (#78). `process_name` is the
	// enriched display name; `raw_process` is the comm as captured.
	raw_process: string | null;
	known_cause: string | null;
	// Key for the identity detail panel (#171); null on pre-identity sessions.
	identity_id: number | null;
	// Container context (#172). Null on sessions written before identities
	// existed; '' when the container is not compose-managed.
	container_image: string | null;
	compose_project: string | null;
	compose_service: string | null;
};

// Liveness state for the in-process poll loop (web → probe pipeline).
// The shape predates the daemon→web merge and is still served at /api/daemon.
export type DaemonStatus = {
	online: boolean;
	last_seen_at: number | null;
	seconds_ago: number | null;
	// undefined = poll loop hasn't reported yet; null = fatrace disabled; string[] = enabled
	fatrace_paths: string[] | null | undefined;
};

// One host-dependency check from the probe's startup preflight (#33).
export type CompatCheck = {
	name: string; // "zfs", "fanotify", "capabilities", "mount /dev", …
	required: string; // ">=2.3.0", "present", "CAP_SYS_ADMIN + CAP_SYS_RAWIO"
	found: string; // "2.2.2", "" (not found), "denied"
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
	wakes_today: number;
	wakes_7d: number;
	wakes_30d: number;
	top_waker_7d: { container_name: string; wake_count: number } | null;
};

// One aggregated wake cause for the dashboard's Wake Causes card.
export type WakeCause = {
	process: string;
	source: AttributionSource;
	wakes: number;
	peak: number;
	// The identity behind most of this cause's wakes, and how many distinct ones
	// the row actually covers (#171). A cause is grouped by process *name*, which
	// several identities can share, so the panel qualifies itself when count > 1.
	identity_id: number | null;
	identity_count: number;
};

// Alerts (#116). Mirrors @spinwatch/shared's Alert; severity maps to the panel's
// tone. An alert is active while cleared_at is null, acknowledged once acked_at
// is set.
export type AlertSeverity = 'critical' | 'warn' | 'info';

export type Alert = {
	id: number;
	key: string;
	rule: string;
	severity: AlertSeverity;
	title: string;
	detail: string | null;
	context: Record<string, unknown> | null;
	raised_at: number;
	updated_at: number;
	acked_at: number | null;
	cleared_at: number | null;
};

export type AlertsResponse = {
	alerts: Alert[];
	counts: { total: number; unacked: number };
};

export type ProbeLog = {
	time: number;
	level: string; // "DEBUG" | "INFO" | "WARN" | "ERROR"
	msg: string;
	attrs?: Record<string, unknown>;
};

export type LogsPage = {
	entries: ProbeLog[];
	has_more: boolean;
};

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

export type KbProgram = {
	id: string;
	label: string;
	category: string;
	expected: boolean;
	advice: string;
	docs_url: string | null;
};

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
	sample_path: string; // representative, not exhaustive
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
	matched_signature: number | null;
	candidates: { id: string; specificity: number }[];
	rows_affected: number;
	trigger: string | null; // 'boot' | 'manual'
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

export type IdentityDetail = {
	identity: Identity;
	// Resolved from the knowledge base at request time, never stored. Null both
	// when nothing matched and when the stored id has left the registry.
	program: (KbProgram & { sources: string[] }) | null;
	// Set only in that second case: a cause we no longer recognise.
	stale_cause: string | null;
	audit: IdentityAuditEntry[];
	activity: IdentityActivity;
};

export type SystemInfo = {
	hostname: string;
	os_version: string | null;
	app_version: string;
	app_commit: string;
};

// A DB-backed API token, as listed on the Settings page. The secret itself is
// never returned here — only its non-secret display `prefix`.
export type ApiKey = {
	id: number;
	name: string;
	prefix: string;
	created_at: number;
	last_used_at: number | null;
};

// Creating a key returns the full plaintext token exactly once; it is shown to
// the user then and never retrievable again.
export type CreatedApiKey = ApiKey & { token: string };

// Fired whenever any API call comes back 401, so the auth gate can drop the
// user back to the login screen even mid-session (e.g. after a cookie expires).
export const AUTH_EXPIRED_EVENT = 'sw:auth-expired';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
	const res = await fetch(path, init);
	if (res.status === 401) {
		window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
		throw new Error(`${init?.method ?? 'GET'} ${path}: 401`);
	}
	if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${path}: ${res.status}`);
	return res.json();
}

// ── Database-maintenance plumbing ─────────────────────────────────────────
// These three endpoints hand back or destroy the whole database, so they are
// the one place where the generic `request` helper is not enough: the server's
// refusals are actionable ("that file is not a SQLite database", "backup is
// from a newer SpinWatch"), and the modal shows them verbatim rather than a
// status code.

export type ImportSummary = { ok: true; tables: number; rows: number; schema: number; backedUpTo: string | null };
export type ResetSummary = { ok: true; tablesCleared: number; backedUpTo: string | null };

// Sent on every maintenance request. A custom header cannot ride a cross-origin
// request without a CORS preflight the server never answers, so it is what
// stops a hostile page from driving these endpoints with the user's cookie.
const CONFIRM_HEADER = 'X-SpinWatch-Confirm';

async function maintenanceRequest(operation: string, path: string, init: RequestInit = {}): Promise<Response> {
	const res = await fetch(path, {
		...init,
		method: 'POST',
		headers: { [CONFIRM_HEADER]: operation, ...(init.headers ?? {}) },
	});
	if (res.status === 401) {
		window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
		throw new Error('Your session expired — sign in again.');
	}
	if (!res.ok) {
		// Surface the server's reason when it sent one; fall back to the status.
		let message = `${path}: ${res.status}`;
		try {
			const body = (await res.json()) as { error?: string };
			if (body?.error) message = body.error;
		} catch {
			// Non-JSON error body — keep the status-code message.
		}
		throw new Error(message);
	}
	return res;
}

export type AuthStatus = {
	enabled: boolean;
	authenticated: boolean;
	user: string | null;
};

export const auth = {
	status: () => request<AuthStatus>('/api/auth/status'),
	login: (username: string, password: string) =>
		request<{ ok: boolean; user: string | null }>('/api/auth/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username, password }),
		}),
	logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
};

// One pool's ZFS state (#209), from GET /api/pools. Distinct from the per-drive
// reading on Disk: a pool rebuilding after a fault reads ONLINE at every leaf
// while the pool itself is DEGRADED.
export type PoolStatus = {
	name: string;
	health: string;
	status_text: string;
	errors_text: string;
};

export const api = {
	getDisks: () => request<Disk[]>('/api/disks'),
	getDisk: (id: number) => request<Disk>(`/api/disks/${id}`),
	// The four timeline reads take an optional AbortSignal: the loader fires a fresh
	// batch on every window commit (each pan/zoom) and every clock tick, and aborts
	// the superseded one rather than leaving it to land out of order.
	getDiskStates: (id: number, params?: { from?: number; to?: number; limit?: number }, signal?: AbortSignal) => {
		const q = new URLSearchParams(params as Record<string, string>).toString();
		return request<DiskState[]>(`/api/disks/${id}/states${q ? '?' + q : ''}`, { signal });
	},
	getCoverage: (params?: { from?: number; to?: number }, signal?: AbortSignal) => {
		const q = new URLSearchParams(params as Record<string, string>).toString();
		return request<Coverage[]>(`/api/coverage${q ? '?' + q : ''}`, { signal });
	},
	getMemberships: (params?: { from?: number; to?: number }) => {
		const q = new URLSearchParams(params as Record<string, string>).toString();
		return request<Membership[]>(`/api/memberships${q ? '?' + q : ''}`);
	},
	getEvents: (params?: { disk_id?: number; from?: number; to?: number; limit?: number }, signal?: AbortSignal) => {
		const q = new URLSearchParams(params as Record<string, string>).toString();
		return request<WakeEvent[]>(`/api/events${q ? '?' + q : ''}`, { signal });
	},
	getEventAttributions: (id: number) => request<WakeAttribution[]>(`/api/events/${id}/attributions`),
	getActivity: (params?: { pool?: string; from?: number; to?: number }, signal?: AbortSignal) => {
		const q = new URLSearchParams(params as Record<string, string>).toString();
		return request<ActivitySession[]>(`/api/activity${q ? '?' + q : ''}`, { signal });
	},

	// ZFS maintenance spans (#210): the scrubs and resilvers that keep drives
	// spinning with no process behind them.
	getMaintenance(
		params: { pool?: string; from?: number; to?: number } = {},
		signal?: AbortSignal,
	): Promise<MaintenanceSpanDTO[]> {
		const q = new URLSearchParams(
			Object.entries(params).filter(([, v]) => v !== undefined) as [string, string][],
		).toString();
		return request<MaintenanceSpanDTO[]>(`/api/zfs/maintenance${q ? '?' + q : ''}`, { signal });
	},
	getPools: (signal?: AbortSignal) => request<PoolStatus[]>('/api/pools', { signal }),
	getKbDigest: () => request<KbDigest>('/api/knowledge/digest'),
	dismissKbDigest: () => request<{ ok: boolean }>('/api/knowledge/digest/dismiss', { method: 'POST' }),
	getKbPrograms: () => request<{ fingerprint: string; programs: KbProgram[] }>('/api/knowledge/programs'),
	getIdentity: (id: number) => request<IdentityDetail>(`/api/identities/${id}`),
	getStats: () => request<Stats>('/api/stats'),
	getWakeCauses: (range: string) => request<WakeCause[]>(`/api/stats/causes?range=${range}`),
	getDaemonStatus: () => request<DaemonStatus>('/api/daemon'),
	getProbeCompat: () => request<ProbeCompat>('/api/compat'),
	getConfig: () => request<Record<string, string>>('/api/config'),
	patchConfig: (patch: Record<string, string>) =>
		request<{ ok: boolean }>('/api/config', {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch),
		}),
	patchDevice: (id: number, patch: { label?: string }) =>
		request<{ ok: boolean }>(`/api/config/devices/${id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch),
		}),
	sleepDrive: (diskId: number) => request<{ ok: boolean }>(`/api/control/sleep/${diskId}`, { method: 'POST' }),
	getAlerts: (params?: { include?: 'cleared' }) => {
		const q = params?.include ? `?include=${params.include}` : '';
		return request<AlertsResponse>(`/api/alerts${q}`);
	},
	ackAlert: (id: number) => request<{ ok: boolean }>(`/api/alerts/${id}/ack`, { method: 'POST' }),
	getApiKeys: () => request<ApiKey[]>('/api/keys'),
	createApiKey: (name: string) =>
		request<CreatedApiKey>('/api/keys', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name }),
		}),
	deleteApiKey: (id: number) => request<{ ok: boolean }>(`/api/keys/${id}`, { method: 'DELETE' }),
	getSystemInfo: () => request<SystemInfo>('/api/system'),
	getLogs: (params?: { limit?: number; before?: number; level?: string; search?: string }) => {
		const q = new URLSearchParams();
		if (params?.limit !== undefined) q.set('limit', String(params.limit));
		if (params?.before !== undefined) q.set('before', String(params.before));
		if (params?.level) q.set('level', params.level);
		if (params?.search) q.set('search', params.search);
		const qs = q.toString();
		return request<LogsPage>(`/api/probe/logs${qs ? '?' + qs : ''}`);
	},
	logsDownloadUrl: '/api/probe/logs/download',

	// ── Database maintenance ─────────────────────────────────────────────────
	// Whole-database operations. Every one is a POST carrying the confirmation
	// header the server demands — see the header comment in
	// server/src/routes/api/maintenance.ts for why these are not plain GETs and
	// why the header exists (it is the CSRF control for cookie-authenticated
	// callers, so it must be sent on all three).
	exportDatabase: () => maintenanceRequest('export', '/api/maintenance/export').then(res => res.blob()),

	importDatabase: (file: File) => {
		const body = new FormData();
		body.set('file', file);
		return maintenanceRequest('import', '/api/maintenance/import', { body }).then(
			res => res.json() as Promise<ImportSummary>,
		);
	},

	resetDatabase: () =>
		maintenanceRequest('reset', '/api/maintenance/reset').then(res => res.json() as Promise<ResetSummary>),
};
