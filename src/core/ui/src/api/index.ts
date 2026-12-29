import type {
	AlertSeverity,
	CaptureCoverage,
	ChangeComparison,
	DiagnosticReportRequest,
	EnhancedTracingSetting,
	DriveIo,
	DrivePower,
	FleetPower,
	ChangeMarker,
	NewOperatorMarker,
	LogLevelName,
	LogLevels,
	LogLevelSaveResult,
	LogService,
	NotificationSettings,
	PlatterIoResponse,
	PoolMonitoring,
	SleepInspection,
	WattEstimates,
	ManagedPreview,
	RemedyActionResult,
	RemedyId,
	RemedyWriteKeyInfo,
	SystemChanges,
	WakeSmbClients,
	TimelineStatesResponse,
	TimelineWake,
} from '@spinwatch/shared';
export * from './types';

import type {
	ActivityItemDTO,
	AlertsResponse,
	ApiKey,
	CreatedApiKey,
	DaemonStatus,
	Disk,
	CauseDetail,
	CauseSource,
	IdentityDetail,
	IdentityListItem,
	IdentityEvent,
	ProcessGroupItem,
	ProcessGroupDetail,
	KbDigest,
	KbGuidance,
	KbProgram,
	LogsPage,
	Membership,
	PlatformClearResult,
	PlatformSaveResult,
	PlatformStatus,
	ProbeCompat,
	Stats,
	SystemInfo,
	TierNotice,
	WakeAttribution,
	WakeCauses,
	WakeEvent,
} from './types';

// Fired whenever any API call comes back 401, so the auth gate can drop the
// user back to the login screen even mid-session (e.g. after a cookie expires).
export const AUTH_EXPIRED_EVENT = 'sw:auth-expired';

export class SessionExpiredError extends Error {}

export class HttpError extends Error {
	status: number;
	// The server's machine-readable reason, where it gives one (the probe's verdict code).
	code?: string;
	constructor(message: string, status: number, code?: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

function checkSession(res: Response) {
	if (res.status !== 401) return;
	window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
	throw new SessionExpiredError('Your session expired. Sign in again.');
}

async function requestResponse(path: string, init?: RequestInit): Promise<Response> {
	const res = await fetch(path, init);
	checkSession(res);
	if (!res.ok) throw new HttpError(`${init?.method ?? 'GET'} ${path}: ${res.status}`, res.status);
	return res;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
	return (await requestResponse(path, init)).json();
}

type EventsParams = {
	disk_id?: number;
	pool?: string;
	from?: number;
	to?: number;
	limit?: number;
	before?: string;
};

function eventsPath(params: EventsParams = {}): string {
	const q = new URLSearchParams(
		Object.entries(params)
			.filter(([, v]) => v !== undefined)
			.map(([k, v]) => [k, String(v)]),
	).toString();
	return `/api/events${q ? '?' + q : ''}`;
}

// request() for endpoints whose refusals are actionable — "host is required",
// "that file is not a SQLite database" — where a status code would send the
// user to the logs for something the server already explained.
async function requestWithReason<T>(path: string, init?: RequestInit): Promise<T> {
	const res = await fetch(path, init);
	checkSession(res);
	if (!res.ok) throw await reasonFromResponse(res, path);
	return res.json();
}

// An action's refusals are results too (they carry a code and message), so the
// body is read whatever the status; only a body that is not one throws.
async function remedyAction(path: string, op: string, body: unknown): Promise<RemedyActionResult> {
	const res = await fetch(path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'X-SpinWatch-Confirm': op },
		body: JSON.stringify(body),
	});
	checkSession(res);
	const json = (await res.json().catch(() => null)) as RemedyActionResult | { error?: string } | null;
	if (json && 'code' in json) return json;
	throw new Error((json && 'error' in json && json.error) || `${path}: ${res.status}`);
}

async function reasonFromResponse(res: Response, path: string): Promise<Error> {
	try {
		const body = (await res.json()) as { error?: string; code?: string };
		if (body?.error) return new HttpError(body.error, res.status, body.code);
	} catch {
		// Non-JSON error body — fall through to the status-code message.
	}
	return new HttpError(`${path}: ${res.status}`, res.status);
}

// These three endpoints hand back or destroy the whole database, and are the one
// place the generic `request` helper is not enough: the server's refusals are
// actionable ("that file is not a SQLite database", "backup is from a newer
// SpinWatch"), and the modal shows them verbatim rather than a status code.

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
	checkSession(res);
	if (!res.ok) throw await reasonFromResponse(res, path);
	return res;
}

export type AuthStatus = {
	// True until the instance has an admin account. Auth is mandatory (#243), so
	// this is the only state in which anything is reachable without a session.
	setup_required: boolean;
	authenticated: boolean;
	user: string | null;
};

export const setup = {
	createAccount: (username: string, password: string) =>
		requestWithReason<{ ok: boolean; user: string }>('/api/setup/account', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username, password }),
		}),
};

export const auth = {
	status: () => request<AuthStatus>('/api/auth/status'),
	login: (username: string, password: string) =>
		requestWithReason<{ ok: boolean; user: string | null }>('/api/auth/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username, password }),
		}),
	logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
	changePassword: (current: string, next: string) =>
		requestWithReason<{ ok: boolean }>('/api/auth/password', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ current, next }),
		}),
};

// One pool's ZFS state (#209), from GET /api/pools. Distinct from the per-drive
// reading on Disk: a pool rebuilding after a fault reads ONLINE at every leaf
// while the pool itself is DEGRADED.
export type PoolStatus = {
	name: string;
	health: string;
	status_text: string;
	errors_text: string;
	// Members the probe reports as SSDs, by role (#310). Named, never monitored.
	unmonitored_ssds?: { class: string; count: number }[];
};

export const api = {
	createDiagnosticReport: (body: DiagnosticReportRequest) =>
		requestWithReason<Record<string, unknown>>('/api/diagnostics/report', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		}),
	getDisks: () => request<Disk[]>('/api/disks'),
	getDisk: (id: number) => request<Disk>(`/api/disks/${id}`),
	getFleetPower: (params: Record<string, string>, signal?: AbortSignal) =>
		request<FleetPower>(`/api/power?${new URLSearchParams(params)}`, { signal }),
	getDriveIo: (id: number, params: Record<string, string>, signal?: AbortSignal) =>
		request<DriveIo>(`/api/disks/${id}/io?${new URLSearchParams(params)}`, { signal }),
	getDrivePower: (id: number, params: Record<string, string>, signal?: AbortSignal) =>
		request<DrivePower>(`/api/disks/${id}/power?${new URLSearchParams(params)}`, { signal }),
	// The four timeline reads take an optional AbortSignal: the loader fires a fresh
	// batch on every window commit (each pan/zoom) and every clock tick, and aborts
	// the superseded one rather than leaving it to land out of order.
	getStateTiles: (params: { disks: number[]; from: number; to: number; tile: number }, signal?: AbortSignal) => {
		const q = new URLSearchParams({
			disks: params.disks.join(','),
			from: String(params.from),
			to: String(params.to),
			tile: String(params.tile),
		});
		return request<TimelineStatesResponse>(`/api/timeline/states?${q}`, { signal });
	},
	getMemberships: (params?: { from?: number; to?: number }, signal?: AbortSignal) => {
		const q = new URLSearchParams(params as Record<string, string>).toString();
		return request<Membership[]>(`/api/memberships${q ? '?' + q : ''}`, { signal });
	},
	getEvents: (params?: EventsParams, signal?: AbortSignal) => request<WakeEvent[]>(eventsPath(params), { signal }),
	// `nextCursor` is the server's `X-Next-Cursor`: null means this was the last page.
	getEventsPage: async (params?: EventsParams, signal?: AbortSignal) => {
		const res = await requestResponse(eventsPath(params), { signal });
		return { events: (await res.json()) as WakeEvent[], nextCursor: res.headers.get('X-Next-Cursor') };
	},
	getEventAttributions: (id: number) => request<WakeAttribution[]>(`/api/events/${id}/attributions`),
	getEventSmb: (id: number, signal?: AbortSignal) => request<WakeSmbClients>(`/api/events/${id}/smb`, { signal }),
	getActivity: (params?: { pool?: string; from?: number; to?: number }, signal?: AbortSignal) => {
		const q = new URLSearchParams(params as Record<string, string>).toString();
		return request<ActivityItemDTO[]>(`/api/activity${q ? '?' + q : ''}`, { signal });
	},
	getPlatterIo: (params: { from: number; to: number; span: number }, signal?: AbortSignal) => {
		const q = new URLSearchParams({
			from: String(params.from),
			to: String(params.to),
			span: String(params.span),
		}).toString();
		return request<PlatterIoResponse>(`/api/platter-io?${q}`, { signal });
	},
	// Without `to`, through the server's now.
	getTimelineWakes: (params: { from: number; to?: number }, signal?: AbortSignal) => {
		const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
		return request<TimelineWake[]>(`/api/timeline/wakes?${q}`, { signal });
	},
	getPools: (signal?: AbortSignal) => request<PoolStatus[]>('/api/pools', { signal }),
	getPoolMonitoring: () => request<PoolMonitoring[]>('/api/pools/monitoring'),
	setPoolMonitored: (pool: string, monitored: boolean) =>
		requestWithReason<PoolMonitoring[]>(`/api/pools/monitoring/${encodeURIComponent(pool)}`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ monitored }),
		}),
	getInspection: () => request<SleepInspection>('/api/inspection'),
	getRemedies: () => request<SystemChanges>('/api/remedies'),
	// The managed path (#430). Writes carry the confirm header the server requires.
	getRemedyPreview: (id: RemedyId) => request<ManagedPreview>(`/api/remedies/${id}/preview`),
	applyRemedy: (id: RemedyId, fingerprint: string) =>
		remedyAction(`/api/remedies/${id}/apply`, 'remedy-apply', { fingerprint, confirm: 'apply' }),
	undoRemedy: (id: RemedyId) => remedyAction(`/api/remedies/${id}/undo`, 'remedy-undo', { confirm: 'remove' }),
	getRemedyWriteKey: () => request<RemedyWriteKeyInfo>('/api/remedies/write-key'),
	saveRemedyWriteKey: (username: string, apiKey: string) =>
		requestWithReason<RemedyWriteKeyInfo>('/api/remedies/write-key', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json', 'X-SpinWatch-Confirm': 'remedy-write-key' },
			body: JSON.stringify({ username, api_key: apiKey }),
		}),
	deleteRemedyWriteKey: () =>
		requestWithReason<RemedyWriteKeyInfo>('/api/remedies/write-key', {
			method: 'DELETE',
			headers: { 'X-SpinWatch-Confirm': 'remedy-write-key' },
		}),
	// Change markers and the before/after around one (#428).
	getChangeMarkers: (params: { from?: number; to?: number } = {}, signal?: AbortSignal) => {
		const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
		return request<ChangeMarker[]>(`/api/change-markers${q ? '?' + q : ''}`, { signal });
	},
	createChangeMarker: (body: NewOperatorMarker) =>
		requestWithReason<ChangeMarker>('/api/change-markers', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		}),
	deleteChangeMarker: async (id: number) => {
		const res = await fetch(`/api/change-markers/${id}`, { method: 'DELETE' });
		checkSession(res);
		if (!res.ok) throw await reasonFromResponse(res, `/api/change-markers/${id}`);
	},
	getChangeComparison: (id: number, days?: number, signal?: AbortSignal) =>
		request<ChangeComparison>(`/api/change-markers/${id}/comparison${days ? `?days=${days}` : ''}`, { signal }),
	getKbDigest: () => request<KbDigest>('/api/knowledge/digest'),
	dismissKbDigest: () => request<{ ok: boolean }>('/api/knowledge/digest/dismiss', { method: 'POST' }),
	getTierNotice: () => request<TierNotice>('/api/drive-database/tier-changes'),
	getWattEstimates: () => request<WattEstimates>('/api/drive-database/estimates'),
	dismissTierNotice: () => request<{ ok: boolean }>('/api/drive-database/tier-changes/dismiss', { method: 'POST' }),
	getKbPrograms: () => request<{ fingerprint: string; programs: KbProgram[] }>('/api/knowledge/programs'),
	listIdentities: () => request<IdentityListItem[]>('/api/identities'),
	getIdentity: (id: number, sessionId?: number) =>
		request<IdentityDetail>(`/api/identities/${id}${sessionId ? `?session=${sessionId}` : ''}`),
	getCause: (source: CauseSource, name: string) =>
		request<CauseDetail>(`/api/causes/${source}/${encodeURIComponent(name)}`),
	getCauseGuidance: (source: CauseSource, name: string) =>
		request<{ guidance: KbGuidance | null }>(`/api/knowledge/guidance/${source}/${encodeURIComponent(name)}`),
	getIdentityEvents: (id: number, limit?: number) =>
		request<IdentityEvent[]>(`/api/identities/${id}/events${limit ? `?limit=${limit}` : ''}`),
	listProcessGroups: (window: { from?: number; to?: number } = {}, signal?: AbortSignal) => {
		const q = new URLSearchParams(window as Record<string, string>).toString();
		return request<ProcessGroupItem[]>(`/api/process-groups${q ? '?' + q : ''}`, { signal });
	},
	getProcessGroup: (name: string) => request<ProcessGroupDetail>(`/api/process-groups/${encodeURIComponent(name)}`),
	getProcessGroupEvents: (name: string, limit?: number) =>
		request<IdentityEvent[]>(`/api/process-groups/${encodeURIComponent(name)}/events${limit ? `?limit=${limit}` : ''}`),
	getStats: () => request<Stats>('/api/stats'),
	getWakeCauses: (params: { from: number; to: number }, signal?: AbortSignal) => {
		const q = new URLSearchParams(params as unknown as Record<string, string>).toString();
		return request<WakeCauses>(`/api/stats/causes?${q}`, { signal });
	},
	getDaemonStatus: () => request<DaemonStatus>('/api/daemon'),
	getProbeCompat: () => request<ProbeCompat>('/api/compat'),
	getCaptureCoverage: () => request<CaptureCoverage>('/api/capture'),
	getConfig: () => request<Record<string, string>>('/api/config'),
	getPreference: (key: 'dashboard') => request<{ value: unknown }>(`/api/preferences/${key}`),
	putPreference: (key: 'dashboard', value: object) =>
		request<{ ok: boolean }>(`/api/preferences/${key}`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ value }),
		}),
	patchConfig: (patch: Record<string, string>) =>
		requestWithReason<{ ok: boolean }>('/api/config', {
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
	createApiKey: (name: string, access: 'read' | 'write' = 'read') =>
		request<CreatedApiKey>('/api/keys', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name, access }),
		}),
	deleteApiKey: (id: number) => request<{ ok: boolean }>(`/api/keys/${id}`, { method: 'DELETE' }),
	getSystemInfo: () => request<SystemInfo>('/api/system'),

	// TrueNAS platform credential (#242). The key travels in one direction only:
	// savePlatformCredential sends it, and nothing reads it back.
	getPlatformStatus: () => request<PlatformStatus>('/api/platform'),
	savePlatformCredential: (body: {
		host: string;
		username: string;
		api_key: string;
		tls_skip_verify: boolean;
		auth_mechanism: string;
	}) =>
		requestWithReason<PlatformSaveResult>('/api/platform/credential', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		}),
	deletePlatformCredential: () =>
		requestWithReason<PlatformClearResult>('/api/platform/credential', { method: 'DELETE' }),
	// The topic URL goes in and is never read back (#38). An absent url keeps the stored one.
	getNotifications: () => request<NotificationSettings>('/api/notifications'),
	saveNotifications: (body: { url?: string; min_severity: AlertSeverity }) =>
		requestWithReason<NotificationSettings>('/api/notifications', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		}),
	deleteNotifications: () => requestWithReason<NotificationSettings>('/api/notifications', { method: 'DELETE' }),
	testNotification: () => requestWithReason<{ ok: true }>('/api/notifications/test', { method: 'POST' }),
	// Core and probe lines merged newest-first (#34); `source` narrows to one.
	getLogs: (params?: { limit?: number; cursor?: string; level?: string; search?: string; source?: LogService }) => {
		const q = new URLSearchParams();
		if (params?.limit !== undefined) q.set('limit', String(params.limit));
		if (params?.cursor) q.set('cursor', params.cursor);
		if (params?.level) q.set('level', params.level);
		if (params?.search) q.set('search', params.search);
		if (params?.source) q.set('source', params.source);
		const qs = q.toString();
		return request<LogsPage>(`/api/logs${qs ? '?' + qs : ''}`);
	},
	logsDownloadUrl: (source?: LogService) => `/api/logs/download${source ? `?source=${source}` : ''}`,
	getEnhancedTracing: () => request<EnhancedTracingSetting>('/api/enhanced-tracing'),
	setEnhancedTracing: (enabled: boolean) =>
		requestWithReason<EnhancedTracingSetting>('/api/enhanced-tracing', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ enabled }),
		}),
	clearEnhancedTracing: () => requestWithReason<EnhancedTracingSetting>('/api/enhanced-tracing', { method: 'DELETE' }),
	getLogLevels: () => request<LogLevels>('/api/log-levels'),
	setLogLevel: (service: LogService, level: LogLevelName) =>
		requestWithReason<LogLevelSaveResult>(`/api/log-levels/${service}`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ level }),
		}),
	clearLogLevel: (service: LogService) =>
		requestWithReason<LogLevelSaveResult>(`/api/log-levels/${service}`, { method: 'DELETE' }),

	// ── Database maintenance ─────────────────────────────────────────────────
	// Whole-database operations. Every one is a POST carrying the confirmation
	// header the server demands — see the header comment in
	// server/src/routes/api/maintenance.ts for why these are not plain GETs and
	// why the header exists (it is the CSRF control for cookie-authenticated
	// callers, so it must be sent on all three).
	exportDatabase: (password: string) =>
		maintenanceRequest('export', '/api/maintenance/export', {
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ password }),
		}).then(res => res.blob()),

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
