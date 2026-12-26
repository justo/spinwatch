import type { ComponentProps } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import type { DriveProfile } from '@spinwatch/shared';
import { DriveProfileButton } from './DriveProfileButton';

function Button(props: Omit<ComponentProps<typeof DriveProfileButton>, 'diskId'>) {
	return (
		<MemoryRouter>
			<DriveProfileButton diskId={7} {...props} />
		</MemoryRouter>
	);
}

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
	render(<Button profile={profile} model="HGST HDN726060ALE614" currentState="IDLE" />);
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
	render(<Button profile={profile} model={null} currentState={null} />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	fireEvent.keyDown(screen.getByTestId('drive-profile-popover'), { key: 'Escape' });
	expect(screen.queryByTestId('drive-profile-popover')).toBeNull();
});

test('is a plain readout: no match pattern and no copy action', () => {
	render(<Button profile={profile} model="HGST HDN726060ALE614" currentState={null} />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	const pop = screen.getByTestId('drive-profile-popover');
	expect(pop.textContent).not.toContain(profile.match);
	expect(pop.querySelector('button')).toBeNull();
});

test('focus moves into the dialog and returns to the button on close', () => {
	render(<Button profile={profile} model={null} currentState={null} />);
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
			<Button profile={profile} model={null} currentState={null} />
		</div>,
	);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	fireEvent.pointerMove(screen.getByTestId('drive-profile-popover'));
	expect(moves).toHaveLength(0);
});

test('opens above the button when there is more room there', () => {
	render(<Button profile={profile} model={null} currentState={null} />);
	const button = screen.getByTestId('drive-profile-button');
	button.getBoundingClientRect = () => ({ top: 700, bottom: 712, left: 20, right: 31 }) as DOMRect;
	Object.defineProperty(window, 'innerHeight', { value: 768, configurable: true });
	fireEvent.click(button);
	const pop = screen.getByTestId('drive-profile-popover');
	expect(pop.style.bottom).toBe('72px');
	expect(pop.style.top).toBe('');
});

test('a non-ATA drive says the power-level rows do not apply', () => {
	render(<Button profile={profile} model={null} currentState="UNSUPPORTED" />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	expect(screen.getByTestId('drive-profile-popover').textContent).toContain('do not apply');
});

test('warns about an incomplete entry only when the drive reports a state it omits', () => {
	const { unmount } = render(<Button profile={profile} model={null} currentState="IDLE" />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	expect(screen.queryByTestId('profile-incomplete')).toBeNull();
	unmount();
	render(<Button profile={profile} model={null} currentState="IDLE_A" />);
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
	const { unmount } = render(<Button profile={profile} model={null} currentState="ACTIVE" />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	expect(screen.getByTestId('profile-state-ACTIVE').textContent).not.toContain('researched');
	expect(screen.queryByTestId('profile-incomplete')).toBeNull();
	unmount();
	render(<Button profile={inherited} model={null} currentState="ACTIVE" />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	expect(screen.getByTestId('profile-state-ACTIVE').textContent).toContain('unverified default');
	expect(screen.getByTestId('profile-incomplete').textContent).toContain('unverified for this model');
});

test('shows an unknown byte without a power level', () => {
	render(
		<Button
			profile={{ ...profile, states: [{ state: 'UNKNOWN', tier: 'unreadable', source: 'unrecognised' }] }}
			model={null}
			currentState="UNKNOWN 0x7f"
		/>,
	);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	expect(screen.getByTestId('profile-state-UNKNOWN 0x7f').textContent).toContain('unreadable');
});

test('links to the full entry on the Power page, and Tab reaches the link', async () => {
	render(<Button profile={profile} model={null} currentState={null} />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	const link = screen.getByRole('link', { name: /Full details/ });
	expect(link).toHaveAttribute('href', '/power/drives/7#drive-database');
	fireEvent.keyDown(screen.getByTestId('drive-profile-popover'), { key: 'Tab' });
	expect(document.activeElement).toBe(link);
	fireEvent.keyDown(link, { key: 'Tab', shiftKey: true });
	expect(document.activeElement).toBe(link);
});

test('an entry with researched facts but default power levels is not called unresearched', () => {
	render(<Button profile={{ ...profile, researched: false }} model={null} currentState={null} />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	expect(screen.getByTestId('drive-profile-popover')).toHaveTextContent('partly researched');
});
