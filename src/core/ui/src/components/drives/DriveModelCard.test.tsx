import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import type { WattEstimates } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { makeDisk, RESEARCHED_PROFILE } from '../../test/diskFixture';
import { GENERIC_PROFILE } from '../../test/profileFixture';
import { DriveModelCard } from './DriveModelCard';

const ESTIMATES: WattEstimates[string] = {
	ACTIVE: { watts: 9, basis: 'unused' },
	IDLE: { watts: 5.04, basis: 'idle basis' },
	IDLE_C: { watts: 3.94, basis: 'How it was made' },
	STANDBY_Y: { watts: 2, basis: 'Another way' },
};
const UNLISTED = {
	...GENERIC_PROFILE,
	states: RESEARCHED_PROFILE.states.map(s =>
		s.source === 'researched' || s.source === 'fallback'
			? { state: s.state, tier: s.tier, source: 'base' as const }
			: s,
	),
};

function show(disks: Disk[], estimates?: WattEstimates[string]) {
	render(
		<MemoryRouter>
			<DriveModelCard model={disks[0]!.model} disks={disks} estimates={estimates} />
		</MemoryRouter>,
	);
	return screen.getByRole('region');
}

const row = (state: string) => screen.getByText(state).closest('tr')!;
const states = (details: boolean) =>
	[...document.querySelectorAll('tbody tr')]
		.filter(tr => (tr.closest('details') !== null) === details)
		.map(tr => tr.querySelector('td')!.textContent);

test('lists the levels its drives use first, and keeps the rest closed below', () => {
	const card = show([makeDisk({ observed_states: ['ACTIVE'] })]);
	expect(card).toHaveAccessibleName('Example NAS');
	expect(card).toHaveTextContent('EXAMPLE-1 · 7200 RPM · EPC');
	expect(card).toHaveTextContent('A short tip.');
	expect(states(false)).toEqual(['ACTIVE', 'IDLE_C']);
	expect(states(true)).toEqual(['STANDBY_Y', 'STANDBY_Z']);
	expect(screen.getByText('2 more, not seen recently').closest('details')).not.toHaveAttribute('open');
	expect(row('ACTIVE')).toHaveTextContent('7.3 W');
	expect(within(row('ACTIVE')).getByText('7.3 W')).toHaveAttribute('title', 'Source: datasheet');
	expect(row('IDLE_C')).toHaveTextContent('low power');
	expect(row('IDLE_C').lastElementChild).toHaveTextContent('heads parked');
	expect(row('IDLE_C')).toHaveTextContent('—');
	for (const s of ['UNKNOWN', 'UNREADABLE', 'UNSUPPORTED']) expect(screen.queryByText(s)).toBeNull();
});

test('links its drives to Power, and says why one is not reporting a level', () => {
	const card = show([
		makeDisk({ label: 'tank-1' }),
		makeDisk({ id: 2, label: 'tank-2', current_raw_state: 'STANDBY_Z', current_tier: 'sleep' }),
		makeDisk({ id: 3, label: 'tank-3', present: false }),
		makeDisk({ id: 4, label: 'tank-4', current_raw_state: null, current_tier: null }),
	]);
	expect(card).toHaveTextContent('tank-1, tank-2, tank-3 (not reported), tank-4 (no reading)');
	expect(within(card).getByRole('link', { name: 'tank-2' })).toHaveAttribute('href', '/power/drives/2');
});

test('the notes column is named only when a level has a note', () => {
	show([makeDisk()]);
	expect(screen.getAllByText('Notes').length).toBeGreaterThan(0);
	cleanup();
	show([makeDisk({ profile: UNLISTED })]);
	expect(screen.queryByText('Notes')).toBeNull();
});

test('a model whose drives have no recorded levels opens the full list', () => {
	show([makeDisk({ current_raw_state: null, current_tier: null })]);
	expect(states(false)).toEqual([]);
	expect(screen.getByText('4 levels').closest('details')).toHaveAttribute('open');
});

test('assumed levels and watts are marked on their own, and the first of each explains the mark', () => {
	show([makeDisk()], ESTIMATES);
	const marked = (state: string) => [...row(state).querySelectorAll('.sw-model__assumed')].map(e => e.textContent);
	expect(marked('ACTIVE')).toEqual([]);
	expect(marked('IDLE_C')).toEqual(['~3.9 W?']);
	expect(marked('STANDBY_Y')).toEqual(['asleep?', '~2.0 W']);
	expect(marked('STANDBY_Z')).toEqual([]);
	expect(within(row('IDLE_C')).getByTitle('How it was made')).toHaveTextContent('~3.9 W');

	fireEvent.click(within(row('STANDBY_Y')).getByRole('button', { name: 'About assumed power levels' }));
	expect(screen.getByRole('dialog')).toHaveTextContent('No data for this model. Showing the ATA default.');
	fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
	fireEvent.click(within(row('IDLE_C')).getByRole('button', { name: 'About estimated watts' }));
	expect(screen.getByRole('dialog')).toHaveTextContent('No data for this model. Estimated from similar drives.');
});

const stats = () =>
	Object.fromEntries(
		screen.queryAllByRole('term').map(dt => {
			const dd = dt.nextElementSibling!;
			return [dt.textContent, [dd.textContent, dd.classList.contains('sw-model__assumed')]];
		}),
	);

test('says what sleep saves, marked as estimated when either side is', () => {
	show([makeDisk()], ESTIMATES);
	// Published STANDBY_Z beats an estimate, and 5.0 − 0.8 adds up as shown.
	expect(stats()).toEqual({ Idle: ['~5.0 W', true], Asleep: ['0.8 W', false], 'Sleep saves': ['~4.2 W', true] });
});

test.each([
	['one side is unknown', undefined],
	['sleep would not save anything', { IDLE: { watts: 0.5, basis: '' } }],
])('no savings when %s', (_, estimates) => {
	show([makeDisk()], estimates);
	expect(stats()).toEqual({});
});

test('a model with no entry gets a badge, its number as the title, and no other text', () => {
	const card = show([makeDisk({ profile: UNLISTED })]);
	expect(card).toHaveAccessibleName('EXAMPLE-1');
	expect(card).toHaveTextContent('Not in database');
	expect([...card.querySelectorAll('.sw-model__facts, p')].map(e => e.textContent)).toEqual(['sda']);
});

test('drives that report no model say so', () => {
	const card = show([makeDisk({ model: null, profile: UNLISTED })]);
	expect(card).toHaveAccessibleName('Model not reported');
	expect(card).not.toHaveTextContent('Not in database');
});

test('drives with no readable power state say so, and no level claims to apply', () => {
	const card = show([makeDisk({ current_raw_state: 'UNSUPPORTED', current_tier: 'unsupported' })], ESTIMATES);
	expect(card).toHaveTextContent('sda (power state can’t be read)');
	expect(stats()).toEqual({});
	expect(screen.getByText('4 levels').closest('details')).not.toHaveAttribute('open');
});

test('an unlisted model with no readable power state gets no table of defaults', () => {
	const card = show([makeDisk({ current_raw_state: 'UNSUPPORTED', current_tier: 'unsupported', profile: UNLISTED })]);
	expect(card).toHaveTextContent('power state can’t be read');
	expect(document.querySelector('table')).toBeNull();
});
