import { api, auth } from '../api';
import { improvementComparison } from '../components/changes/fixtures';
import { ALERTS, DRIVES, HOUR_SEC, NOW_SEC } from './fixtures';
import { DRIVE_IO, FLEET_POWER } from './power';

type Api = typeof api;

const AT_BOOT = { stored: null, current: 'info', boot: 'info', applied: true } as const;
const WAKE_CAUSE = { read_misses: 0, likely_writers: 0, txg_contributors: 0, identity_count: 1, group_name: null };

const FIXTURES: Partial<Api> = {
	getDisks: async () => DRIVES,
	getPools: async () => [
		{ name: 'tank', unmonitored_ssds: [{ class: 'log', count: 1 }] },
		{ name: 'pool2', unmonitored_ssds: [] },
	],
	getAlerts: async () => ({ alerts: ALERTS, counts: { total: ALERTS.length, unacked: ALERTS.length } }),
	getDaemonStatus: async () => ({ online: true, last_seen_at: NOW_SEC, seconds_ago: 5 }),
	getSystemInfo: async () => ({
		hostname: 'mynas',
		os_version: 'TrueNAS 25.10.7',
		app_version: '0.0.0-dev',
		app_commit: 'preview',
	}),
	getProbeCompat: async () => ({ ok: null, checks: [] }),
	getPreference: async () => ({ value: null }),
	getFleetPower: async () => FLEET_POWER,
	getDriveIo: async () => DRIVE_IO,
	getEventSmb: async () => ({
		sampled: true,
		sampled_at: NOW_SEC,
		error: null,
		sessions: [
			{
				session_id: '1',
				username: 'alice',
				machine: 'laptop1',
				addresses: ['ipv4:192.0.2.50:49702'],
				ips: ['192.0.2.50'],
			},
		],
	}),
	getWakeCauses: async () => ({
		total_wakes: 9,
		attributed_wakes: 7,
		rows: [
			{
				...WAKE_CAUSE,
				process: 'smbd',
				source: 'process',
				wakes: 4,
				read_misses: 4,
				last_wake_at: NOW_SEC - HOUR_SEC,
				last_wake_pool: 'tank',
				identity_id: 102,
				group_name: 'smbd',
			},
			{
				...WAKE_CAUSE,
				process: 'restic',
				source: 'process',
				wakes: 2,
				likely_writers: 2,
				last_wake_at: NOW_SEC - 8 * HOUR_SEC,
				last_wake_pool: 'pool2',
				identity_id: 103,
				group_name: 'restic',
			},
			{
				...WAKE_CAUSE,
				process: 'ZFS scrub',
				source: 'zfs',
				wakes: 1,
				last_wake_at: NOW_SEC - 20 * HOUR_SEC,
				last_wake_pool: 'tank',
				identity_id: null,
				identity_count: 0,
			},
		],
	}),
	getChangeComparison: async () => improvementComparison(),
	getKbDigest: async () => ({
		since: 0,
		initialImport: false,
		runs: 1,
		lastRunAt: NOW_SEC,
		identified: { identities: 2, events: 1247 },
		reattributed: { identities: 1, events: 62 },
		lost: { identities: 0, events: 0 },
		guidanceUpdated: { programs: 1, events: 16 },
		empty: false,
	}),
	getTierNotice: async () => ({
		since: 0,
		empty: false,
		disks: [
			{
				diskId: 1,
				label: 'tank-1',
				device: '/dev/sda',
				model: 'EXAMPLE-1',
				changes: [{ rawState: 'STANDBY_Y', from: 'sleep', to: 'low_power', readings: 1204 }],
			},
		],
	}),
	getConfig: async () => ({
		poll_interval_seconds: '30',
		retention_days: '0',
		continuous_attribution_enabled: 'true',
	}),
	getPoolMonitoring: async () => [
		{ pool: 'tank', state: 'monitored', drives: 2 },
		{ pool: 'pool2', state: 'disabled', drives: 1 },
		{ pool: 'boot-pool', state: 'flash_only', drives: 0 },
	],
	getEnhancedTracing: async () => ({ requested: true, effective: { state: 'on', since_ms: NOW_SEC * 1000 } }),
	getLogLevels: async () => ({ core: AT_BOOT, probe: { ...AT_BOOT, stored: 'debug', current: 'debug' } }),
	getApiKeys: async () => [
		{
			id: 1,
			name: 'dashboard',
			access: 'read',
			prefix: 'sw_example',
			created_at: NOW_SEC - 30 * 24 * HOUR_SEC,
			last_used_at: NOW_SEC - HOUR_SEC,
		},
	],
	getPlatformStatus: async () => ({
		credential: {
			configured: true,
			host: 'host.docker.internal',
			username: 'spinwatch',
			tlsSkipVerify: true,
			mechanism: 'auto',
			updatedAt: NOW_SEC,
			revision: 1,
		},
		probe: {
			state: 'connected',
			key_configured: true,
			auth_mechanism: 'scram',
			capabilities: ['disk.query'],
			privilege: { roles: ['READONLY_ADMIN'], full_admin: false },
		},
	}),
	getCauseGuidance: async () => ({
		guidance: {
			id: 'zfs-resilver',
			label: 'ZFS resilver',
			category: 'system',
			expected: false,
			advice: 'A resilver rebuilds data a device is missing. Its drives stay busy until it finishes.',
			docs_url: null,
			sources: [],
		},
	}),
	getRemedyWriteKey: async () => ({ configured: true, username: 'swremedy', updated_at: NOW_SEC }),
	logsDownloadUrl: () => 'data:text/plain;charset=utf-8,Preview%20logs',
};

const refuse = async () => {
	throw new Error('The preview gallery has no server.');
};

// Install before any card renders. Some hooks capture API methods during render.
// The gallery runs for the lifetime of this document, including delayed callbacks.
export function installFixtureApi() {
	// Cards turn a failed request into their own message, so name the missing fixture for the smoke spec.
	const missing = (name: string) => () => {
		console.error(`/preview has no fixture for api.${name}`);
		return refuse();
	};
	Object.assign(api, Object.fromEntries(Object.keys(api).map(name => [name, missing(name)])), FIXTURES);
	auth.changePassword = refuse;
}
