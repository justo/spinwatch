import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import type { DriveProfile } from '@spinwatch/shared';
import { DriveProfileButton, profileSummary } from './DriveProfileButton';

const profile: DriveProfile = {
	name: 'HGST Deskstar NAS',
	match: 'HGST HDN72[0-9]{4}ALE6.*',
	generic: false,
	researched: true,
	power_mgmt: 'apm',
	notes: 'APM-only drive (ACS-2).',
	states: [
		{ state: 'ACTIVE', tier: 'spinning', source: 'researched' },
		{ state: 'IDLE', tier: 'spinning', source: 'researched', note: 'Heads may be parked.' },
		{ state: 'IDLE_A', tier: 'sleep', source: 'fallback' },
		{ state: 'STANDBY', tier: 'sleep', source: 'researched' },
	],
	variant: { match: 'x', rpm: 7200, source: 'datasheet', wattage: { ACTIVE: 6.2, STANDBY: 0.8 } },
};

test('opens a popover with power management, the state mapping and notes', () => {
	render(<DriveProfileButton profile={profile} model="HGST HDN726060ALE614" currentState="IDLE" />);
	expect(screen.queryByTestId('drive-profile-popover')).toBeNull();
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	const pop = screen.getByTestId('drive-profile-popover');
	expect(pop.textContent).toContain('APM');
	expect(pop.textContent).toContain('7200');
	expect(pop.textContent).toContain('APM-only drive');
	expect(pop.textContent).toContain('Heads may be parked.');
	expect(screen.getByTestId('profile-state-IDLE').textContent).toContain('●');
	expect(screen.getByTestId('profile-state-IDLE_A').textContent).toContain('not listed');
	expect(screen.getByTestId('profile-state-STANDBY').textContent).toContain('0.8 W');
});

test('Escape closes it', () => {
	render(<DriveProfileButton profile={profile} model={null} currentState={null} />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	fireEvent.keyDown(document, { key: 'Escape' });
	expect(screen.queryByTestId('drive-profile-popover')).toBeNull();
});

test('the copied summary carries the mapping and its sources', () => {
	const text = profileSummary(profile, 'HGST HDN726060ALE614');
	expect(text).toContain('power management: APM');
	expect(text).toContain('IDLE_A → sleep [fallback]');
	expect(text).toContain('STANDBY → sleep [researched] 0.8 W');
});
