import type { DriveProfile } from '@spinwatch/shared';
import type { Alert } from '../api';
import { HOUR } from '../components/timeline/lib/timeWindow';
import { makeDisk } from '../test/diskFixture';

// Cards show relative times against the real clock, so the fixtures follow it, to the minute.
export const NOW = Math.floor(Date.now() / 60_000) * 60_000;
export const NOW_SEC = NOW / 1000;
export const HOUR_SEC = HOUR / 1000;

const PROFILE: DriveProfile = {
	name: 'Western Digital Red Pro',
	match: 'WDC WD[0-9]+FFBX-.*',
	generic: false,
	researched: true,
	power_mgmt: 'epc',
	tip: null,
	states: [
		{ state: 'ACTIVE', tier: 'spinning', source: 'researched' },
		{ state: 'IDLE_B', tier: 'spinning', source: 'researched' },
		{ state: 'IDLE_C', tier: 'low_power', source: 'researched' },
		{ state: 'STANDBY_Z', tier: 'sleep', source: 'researched' },
	],
	variant: {
		match: 'WD4003FFBX',
		rpm: 7200,
		source: 'datasheet',
		wattage: { ACTIVE: 8.1, IDLE_B: 5.3, STANDBY_Z: 0.8 },
	},
};

export const TANK_DRIVES = [
	makeDisk({
		id: 1,
		device: '/dev/sda',
		label: 'tank-1',
		model: 'WDC WD4003FFBX',
		serial: 'PREVIEW-SDA',
		current_raw_state: 'ACTIVE',
		current_tier: 'spinning',
		observed_states: ['ACTIVE', 'STANDBY_Z'],
		last_state_change: NOW_SEC - HOUR_SEC,
		last_seen_at: NOW_SEC,
		hdd_standby: '30',
		adv_power_mgmt: '1',
		vdev_class: 'data',
		vdev_group: 'mirror-0',
		vdev_state: 'ONLINE',
		wake_count_24h: 4,
		profile: PROFILE,
	}),
	makeDisk({
		id: 2,
		device: '/dev/sdb',
		label: 'tank-2',
		model: 'WDC WD4003FFBX',
		serial: 'PREVIEW-SDB',
		current_raw_state: 'STANDBY_Z',
		current_tier: 'sleep',
		last_state_change: NOW_SEC - 2 * HOUR_SEC,
		last_seen_at: NOW_SEC,
		hdd_standby: '30',
		adv_power_mgmt: '1',
		vdev_class: 'data',
		vdev_group: 'mirror-0',
		vdev_state: 'ONLINE',
		wake_count_24h: 2,
		profile: PROFILE,
	}),
];

export const POOL2_DRIVES = [
	makeDisk({
		id: 3,
		device: '/dev/sdc',
		label: 'pool2-1',
		pool: 'pool2',
		model: 'EXAMPLE-2',
		serial: 'PREVIEW-SDC',
		current_raw_state: 'STANDBY_Z',
		current_tier: 'sleep',
		last_state_change: NOW_SEC - 5 * HOUR_SEC,
		last_seen_at: NOW_SEC,
		hdd_standby: 'ALWAYS ON',
		adv_power_mgmt: 'DISABLED',
	}),
];

export const DRIVES = [...TANK_DRIVES, ...POOL2_DRIVES];

export const ALERTS: Alert[] = [
	{
		id: 1,
		key: 'probe_unreachable:probe',
		rule: 'probe_unreachable',
		severity: 'critical',
		title: 'Probe unreachable',
		detail: 'Drive states and wakes are not being recorded.',
		context: null,
		raised_at: NOW_SEC - HOUR_SEC,
		updated_at: NOW_SEC - HOUR_SEC,
		acked_at: null,
		cleared_at: null,
	},
	{
		id: 2,
		key: 'standby_disabled:disk:3',
		rule: 'standby_disabled',
		severity: 'warn',
		title: 'pool2-1 is set to stay awake',
		detail: 'HDD Standby is ALWAYS ON for this drive in TrueNAS.',
		context: null,
		disk_id: 3,
		pool: 'pool2',
		raised_at: NOW_SEC - 14 * 60,
		updated_at: NOW_SEC - 14 * 60,
		acked_at: null,
		cleared_at: null,
	},
];
