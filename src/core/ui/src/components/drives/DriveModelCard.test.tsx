import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import type { Disk } from '../../api';
import { makeDisk, RESEARCHED_PROFILE } from '../../test/diskFixture';
import { GENERIC_PROFILE } from '../../test/profileFixture';
import { DriveModelCard } from './DriveModelCard';

function show(...disks: Disk[]) {
	render(
		<MemoryRouter>
			<DriveModelCard model={disks[0]!.model} disks={disks} />
		</MemoryRouter>,
	);
	return screen.getByRole('region');
}

const row = (state: string) => screen.getByRole('cell', { name: state }).closest('tr')!;

test('shows every power level with its watts and note', () => {
	const card = show(makeDisk());
	expect(card).toHaveAccessibleName('Example NAS');
	for (const text of ['EXAMPLE-1', '7200 rpm', 'EPC', 'datasheet', 'A note about the whole entry.'])
		expect(within(card).getByText(text)).toBeInTheDocument();
	expect(row('ACTIVE')).toHaveTextContent('7.25 W');
	expect(row('IDLE_C')).toHaveTextContent('Reduced speed.');
	expect(row('IDLE_C')).toHaveTextContent('—');
	expect(card).toHaveTextContent('Levels 3 of 4 confirmed');
	expect(card).toHaveTextContent('Watts 2 of 4 published');
	for (const s of ['UNKNOWN', 'UNREADABLE', 'UNSUPPORTED']) expect(screen.queryByText(s)).toBeNull();
});

test('assumed levels and watts are marked on their own, and the first of each explains the mark', () => {
	const profile = {
		...RESEARCHED_PROFILE,
		states: RESEARCHED_PROFILE.states.map(s => (s.state === 'STANDBY_Z' ? { ...s, source: 'fallback' as const } : s)),
	};
	render(
		<MemoryRouter>
			<DriveModelCard
				model="EXAMPLE-1"
				disks={[makeDisk({ profile })]}
				estimates={{
					ACTIVE: { watts: 9, basis: 'unused' },
					IDLE_C: { watts: 3.94, basis: 'How it was made' },
					STANDBY_Y: { watts: 2, basis: 'Another way' },
				}}
			/>
		</MemoryRouter>,
	);
	const marked = (state: string) => [...row(state).querySelectorAll('.sw-model__assumed')].map(e => e.textContent);
	expect(marked('ACTIVE')).toEqual([]);
	expect(marked('IDLE_C')).toEqual(['~3.9 W?']);
	expect(marked('STANDBY_Y')).toEqual(['asleep?', '~2.0 W']);
	expect(marked('STANDBY_Z')).toEqual(['asleep']);
	expect(within(row('STANDBY_Z')).getByText('0.8 W')).toBeInTheDocument();
	expect(within(row('IDLE_C')).getByTitle('How it was made')).toHaveTextContent('~3.9 W');

	fireEvent.click(within(row('STANDBY_Y')).getByRole('button', { name: 'About assumed power levels' }));
	expect(screen.getByRole('dialog')).toHaveTextContent('standard ATA meaning');
	fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
	fireEvent.click(within(row('IDLE_C')).getByRole('button', { name: 'About estimated watts' }));
	expect(screen.getByRole('dialog')).toHaveTextContent('estimated from similar drives');
});

test('a level with neither a published nor an estimated figure shows a dash', () => {
	show(makeDisk());
	expect(row('STANDBY_Y')).toHaveTextContent('—');
	expect(screen.queryByRole('button', { name: 'About estimated watts' })).toBeNull();
});

test('lists its drives with their own state, each linked to Power', () => {
	show(
		makeDisk({ label: 'tank-1' }),
		makeDisk({ id: 2, label: 'tank-2', current_raw_state: 'STANDBY_Z', current_tier: 'sleep' }),
		makeDisk({ id: 3, label: 'tank-3', present: false }),
	);
	const [one, two, three] = within(screen.getByRole('list', { name: 'Drives of this model' })).getAllByRole('listitem');
	expect(one).toHaveTextContent('low power · IDLE_C');
	expect(two).toHaveTextContent('standby · STANDBY_Z');
	expect(within(two!).getByRole('link', { name: 'tank-2' })).toHaveAttribute('href', '/power/drives/2');
	// A missing drive's last reading is not its state now.
	expect(three).toHaveTextContent('missing');
	expect(three).not.toHaveTextContent('IDLE_C');
});

test.each([
	['Levels 3 of 4 confirmed', 'not confirmed for this model', { ...RESEARCHED_PROFILE, researched: false }],
	[
		'Watts 0 of 4 published',
		'name and nothing more',
		{ ...RESEARCHED_PROFILE, researched: false, notes: null, variant: null, power_mgmt: 'unknown' as const },
	],
	['Not in database', 'no entry for this model', GENERIC_PROFILE],
])('%s: says so, and what that means for the levels', (label, note, profile) => {
	const card = show(makeDisk({ profile }));
	expect(within(card).getByText(label)).toBeInTheDocument();
	expect(card).toHaveTextContent(note);
});

test('a model with no entry is titled by its model number', () => {
	expect(show(makeDisk({ profile: GENERIC_PROFILE }))).toHaveAccessibleName('EXAMPLE-1');
});

test('drives that report no model say so', () => {
	const card = show(makeDisk({ model: null, profile: GENERIC_PROFILE }));
	expect(card).toHaveAccessibleName('Model not reported');
	expect(card).toHaveTextContent('do not report a model');
});

test('drives with no readable power state say the levels do not apply', () => {
	const card = show(makeDisk({ current_raw_state: 'UNSUPPORTED', current_tier: 'unsupported' }));
	expect(card).toHaveTextContent('do not apply');
	expect(card).toHaveTextContent('not supported');
});

test('an unlisted model with no readable power state gets no table of defaults', () => {
	const profile = { ...GENERIC_PROFILE, states: RESEARCHED_PROFILE.states };
	const card = show(makeDisk({ current_raw_state: 'UNSUPPORTED', current_tier: 'unsupported', profile }));
	expect(card).toHaveTextContent('cannot read its power state');
	expect(screen.queryByRole('table')).toBeNull();
});
