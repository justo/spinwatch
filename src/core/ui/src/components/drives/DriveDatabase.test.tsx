import { render, screen, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import type { DriveProfile } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { GENERIC_PROFILE } from '../../test/profileFixture';
import { DriveDatabase } from './DriveDatabase';

const researched: DriveProfile = {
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
		{ state: 'UNKNOWN', tier: 'unreadable', source: 'unrecognised' },
		{ state: 'UNREADABLE', tier: 'unreadable', source: 'probe' },
	],
	variant: { match: 'x', rpm: 7200, source: 'datasheet', wattage: { ACTIVE: 7.25 } },
};

function show(profile: DriveProfile, p: Partial<Disk> = {}) {
	const disk: Disk = {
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
		profile,
		...p,
	};
	render(<DriveDatabase disk={disk} />);
	return screen.getByRole('region', { name: 'Drive database' });
}

const row = (state: string) => screen.getByRole('cell', { name: new RegExp(`^${state}( ?now)?$`) }).closest('tr')!;

test('shows every power level with its watts, basis and note, and marks the current one', () => {
	const section = show(researched);
	for (const text of ['Example NAS', '7200 rpm', 'EPC', 'datasheet', 'A note about the whole entry.'])
		expect(within(section).getByText(text)).toBeInTheDocument();
	expect(row('ACTIVE')).toHaveTextContent('7.25 W');
	expect(row('IDLE_C')).toHaveTextContent('Reduced speed.');
	expect(row('IDLE_C')).toHaveTextContent('now');
	expect(row('IDLE_C')).toHaveTextContent('—');
	expect(row('STANDBY_Y')).toHaveTextContent('unverified default');
	expect(screen.queryByText('UNREADABLE')).toBeNull();
	expect(screen.queryByText('UNKNOWN')).toBeNull();
});

test('a missing drive has no current state', () => {
	show(researched, { present: false });
	expect(row('IDLE_C')).not.toHaveTextContent('now');
});

test('an unknown byte the drive reports gets a row', () => {
	show(researched, { current_raw_state: 'UNKNOWN 0x7f', current_tier: 'unreadable' });
	expect(row('UNKNOWN 0x7f')).toHaveTextContent('unrecognised reading');
});

test('says so when the model has no entry', () => {
	expect(show(GENERIC_PROFILE)).toHaveTextContent('no entry for this model');
});

test('says so when only the power levels are defaults', () => {
	const section = show({ ...researched, researched: false });
	expect(section).toHaveTextContent('have not been verified for this model');
	expect(section).toHaveTextContent('partly researched');
});

test('a drive with no readable power state says the levels do not apply', () => {
	expect(show(GENERIC_PROFILE, { current_raw_state: 'UNSUPPORTED', current_tier: 'unsupported' })).toHaveTextContent(
		'do not apply',
	);
});
