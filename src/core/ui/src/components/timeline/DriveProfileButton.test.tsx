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
		{ state: 'IDLE_A', tier: 'spinning', source: 'fallback' },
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
	expect(screen.getByTestId('profile-state-IDLE_A').textContent).toContain('unverified default');
	expect(screen.getByTestId('profile-state-STANDBY').textContent).toContain('0.8 W');
});

test('Escape closes it', () => {
	render(<DriveProfileButton profile={profile} model={null} currentState={null} />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	fireEvent.keyDown(screen.getByTestId('drive-profile-popover'), { key: 'Escape' });
	expect(screen.queryByTestId('drive-profile-popover')).toBeNull();
});

test('the copied summary carries the mapping and its sources', () => {
	const text = profileSummary(profile, 'HGST HDN726060ALE614');
	expect(text).toContain('power management: APM');
	expect(text).toContain('IDLE_A → spinning [fallback]');
	expect(text).toContain('STANDBY → sleep [researched] 0.8 W');
});

test('without clipboard access the details are offered as selectable text', () => {
	const clip = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
	Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
	try {
		render(<DriveProfileButton profile={profile} model="HGST HDN726060ALE614" currentState={null} />);
		fireEvent.click(screen.getByTestId('drive-profile-button'));
		fireEvent.click(screen.getByText('details as text'));
		expect(screen.getByTestId('drive-profile-text').textContent).toContain('IDLE_A → spinning [fallback]');
	} finally {
		if (clip) Object.defineProperty(navigator, 'clipboard', clip);
		else Reflect.deleteProperty(navigator, 'clipboard');
	}
});

test('focus moves into the dialog and returns to the button on close', () => {
	render(<DriveProfileButton profile={profile} model={null} currentState={null} />);
	const button = screen.getByTestId('drive-profile-button');
	fireEvent.click(button);
	expect(document.activeElement).toBe(screen.getByTestId('drive-profile-popover'));
	fireEvent.keyDown(screen.getByTestId('drive-profile-popover'), { key: 'Escape' });
	expect(document.activeElement).toBe(button);
});

test('pointer movement over the popover does not reach the timeline behind it', () => {
	const moves: number[] = [];
	render(
		<div onPointerMove={() => moves.push(1)}>
			<DriveProfileButton profile={profile} model={null} currentState={null} />
		</div>,
	);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	fireEvent.pointerMove(screen.getByTestId('drive-profile-popover'));
	expect(moves).toHaveLength(0);
});

test('opens above the button when there is more room there', () => {
	render(<DriveProfileButton profile={profile} model={null} currentState={null} />);
	const button = screen.getByTestId('drive-profile-button');
	button.getBoundingClientRect = () => ({ top: 700, bottom: 712, left: 20, right: 31 }) as DOMRect;
	Object.defineProperty(window, 'innerHeight', { value: 768, configurable: true });
	fireEvent.click(button);
	const pop = screen.getByTestId('drive-profile-popover');
	expect(pop.style.bottom).toBe('72px');
	expect(pop.style.top).toBe('');
});

test('a non-ATA drive says the power-level rows do not apply', () => {
	render(<DriveProfileButton profile={profile} model={null} currentState="UNSUPPORTED" />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	expect(screen.getByTestId('drive-profile-popover').textContent).toContain('do not apply');
});

test('warns about an incomplete entry only when the drive reports a state it omits', () => {
	const { unmount } = render(<DriveProfileButton profile={profile} model={null} currentState="IDLE" />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	expect(screen.queryByTestId('profile-incomplete')).toBeNull();
	unmount();
	render(<DriveProfileButton profile={profile} model={null} currentState="IDLE_A" />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	expect(screen.getByTestId('profile-incomplete').textContent).toContain('IDLE_A');
});

test('model-specific rows have no evidence badges, and generic rows warn for the current state', () => {
	const inherited: DriveProfile = {
		...profile,
		researched: false,
		generic: true,
		states: [{ state: 'ACTIVE', tier: 'spinning', source: 'base' }],
	};
	const { unmount } = render(<DriveProfileButton profile={profile} model={null} currentState="ACTIVE" />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	expect(screen.getByTestId('profile-state-ACTIVE').textContent).not.toContain('researched');
	expect(screen.queryByTestId('profile-incomplete')).toBeNull();
	unmount();
	render(<DriveProfileButton profile={inherited} model={null} currentState="ACTIVE" />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	expect(screen.getByTestId('profile-state-ACTIVE').textContent).toContain('unverified default');
	expect(screen.getByTestId('profile-incomplete').textContent).toContain('unverified for this model');
});

test('shows an unknown byte without a power level', () => {
	render(
		<DriveProfileButton
			profile={{ ...profile, states: [{ state: 'UNKNOWN', tier: 'unreadable', source: 'unrecognised' }] }}
			model={null}
			currentState="UNKNOWN 0x7f"
		/>,
	);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	expect(screen.getByTestId('profile-state-UNKNOWN 0x7f').textContent).toContain('unreadable');
});
