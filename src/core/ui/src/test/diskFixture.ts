import type { DriveProfile } from '@spinwatch/shared';
import type { Disk } from '../api';

/** A researched entry with one default level, as `Disk.profile` carries it. */
export const RESEARCHED_PROFILE: DriveProfile = {
	name: 'Example NAS',
	match: '^EXAMPLE',
	generic: false,
	researched: true,
	power_mgmt: 'epc',
	notes: 'A note about the whole entry.',
	states: [
		{ state: 'ACTIVE', tier: 'spinning', source: 'researched' },
		{ state: 'IDLE_C', tier: 'low_power', source: 'researched', note: 'Reduced speed.' },
		{ state: 'STANDBY_Y', tier: 'sleep', source: 'fallback' },
		{ state: 'STANDBY_Z', tier: 'sleep', source: 'researched' },
		{ state: 'UNKNOWN', tier: 'unreadable', source: 'unrecognised' },
		{ state: 'UNREADABLE', tier: 'unreadable', source: 'probe' },
		{ state: 'UNSUPPORTED', tier: 'unsupported', source: 'probe' },
	],
	variant: { match: 'x', rpm: 7200, source: 'datasheet', wattage: { ACTIVE: 7.25, STANDBY_Z: 0.8 } },
};

export const makeDisk = (p: Partial<Disk> = {}): Disk => ({
	id: 1,
	device: '/dev/sda',
	label: null,
	pool: 'tank',
	model: 'EXAMPLE-1',
	serial: null,
	spec_id: null,
	current_raw_state: 'IDLE_C',
	current_tier: 'low_power',
	last_state_change: null,
	last_seen_at: null,
	present: true,
	wake_count_24h: 0,
	wake_count_7d: 0,
	profile: RESEARCHED_PROFILE,
	...p,
});
