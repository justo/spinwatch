import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import type { Disk } from '../../api';
import { makeDisk, RESEARCHED_PROFILE } from '../../test/diskFixture';
import { GENERIC_PROFILE } from '../../test/profileFixture';
import { DriveProfileButton } from './DriveProfileButton';

const Button = (p: Partial<Disk>) => (
	<MemoryRouter>
		<DriveProfileButton disk={makeDisk(p)} />
	</MemoryRouter>
);

function open(p: Partial<Disk> = {}) {
	render(<Button {...p} />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	return screen.getByTestId('drive-profile-popover');
}

const rows = () => screen.queryAllByRole('row').map(r => r.dataset.testid?.replace('profile-state-', ''));

test('lists only the levels this drive was seen in, with watts, and marks the current one', () => {
	const pop = open({ observed_states: ['STANDBY_Z', 'IDLE_C', 'ACTIVE'] });
	expect(rows()).toEqual(['ACTIVE', 'IDLE_C', 'STANDBY_Z']);
	expect(screen.getByTestId('profile-state-STANDBY_Z')).toHaveTextContent('0.8 W');
	expect(screen.getByTestId('profile-state-IDLE_C')).toHaveTextContent('now');
	expect(screen.getByTestId('profile-state-ACTIVE')).not.toHaveTextContent('now');
	expect(pop).toHaveTextContent('EXAMPLE-1 · 7200 rpm · EPC');
	expect(pop).not.toHaveTextContent('unverified default');
	// Both belong to the Drive models page.
	expect(pop).not.toHaveTextContent('A note about the whole entry.');
	expect(pop).not.toHaveTextContent('datasheet');
});

test('the current level is listed even when nothing else was recorded', () => {
	open();
	expect(rows()).toEqual(['IDLE_C']);
});

test('a missing drive has no current level', () => {
	open({ present: false, observed_states: ['ACTIVE'] });
	expect(rows()).toEqual(['ACTIVE']);
	expect(screen.getByTestId('profile-state-ACTIVE')).not.toHaveTextContent('now');
});

test('marks a listed level the entry does not cover', () => {
	open({ observed_states: ['STANDBY_Y'] });
	expect(screen.getByTestId('profile-state-STANDBY_Y')).toHaveTextContent('unverified default');
	expect(screen.getByTestId('profile-state-IDLE_C')).not.toHaveTextContent('unverified default');
});

test('failed and unknown reads are listed only while current', () => {
	open({ current_raw_state: 'UNKNOWN 0x7f', current_tier: 'unreadable', observed_states: ['ACTIVE', 'UNREADABLE'] });
	expect(rows()).toEqual(['ACTIVE', 'UNKNOWN 0x7f']);
});

test('a drive with no readable power state gets a line instead of rows', () => {
	const pop = open({ current_raw_state: 'UNSUPPORTED', current_tier: 'unsupported' });
	expect(rows()).toEqual([]);
	expect(pop).toHaveTextContent('cannot read this drive’s power state');
});

test('a model with no entry says so once, not on every row', () => {
	const pop = open({
		profile: { ...GENERIC_PROFILE, states: RESEARCHED_PROFILE.states.map(s => ({ ...s, source: 'base' as const })) },
		observed_states: ['ACTIVE'],
	});
	expect(pop).toHaveTextContent('Not in the drive database, so these power levels are unverified defaults.');
	expect(pop.textContent!.match(/unverified/g)).toHaveLength(1);
});

test('links to the model’s full entry, and Tab reaches the link', () => {
	const pop = open();
	const link = screen.getByRole('link', { name: /Full details/ });
	expect(link).toHaveAttribute('href', '/models#model-example-1');
	fireEvent.keyDown(pop, { key: 'Tab' });
	expect(document.activeElement).toBe(link);
	fireEvent.keyDown(link, { key: 'Tab', shiftKey: true });
	expect(document.activeElement).toBe(link);
});

test('Escape closes it', () => {
	render(<Button />);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	fireEvent.keyDown(screen.getByTestId('drive-profile-popover'), { key: 'Escape' });
	expect(screen.queryByTestId('drive-profile-popover')).toBeNull();
});

test('focus moves into the dialog and returns to the button on close', () => {
	render(<Button />);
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
			<Button />
		</div>,
	);
	fireEvent.click(screen.getByTestId('drive-profile-button'));
	fireEvent.pointerMove(screen.getByTestId('drive-profile-popover'));
	expect(moves).toHaveLength(0);
});

test('opens above the button when there is more room there', () => {
	render(<Button />);
	const button = screen.getByTestId('drive-profile-button');
	button.getBoundingClientRect = () => ({ top: 700, bottom: 712, left: 20, right: 31 }) as DOMRect;
	Object.defineProperty(window, 'innerHeight', { value: 768, configurable: true });
	fireEvent.click(button);
	const pop = screen.getByTestId('drive-profile-popover');
	expect(pop.style.bottom).toBe('72px');
	expect(pop.style.top).toBe('');
});
