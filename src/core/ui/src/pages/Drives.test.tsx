import { describe, test, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { useStore } from '../store';
import Drives from './Drives';
import { api } from '../api';
import type { Disk } from '../api';
import { GENERIC_PROFILE } from '../test/profileFixture';

function disk(p: Partial<Disk> = {}): Disk {
	return {
		id: 1,
		device: '/dev/sda',
		label: 'tank-1',
		pool: 'tank',
		model: 'MODEL-A',
		serial: 'SERIAL123',
		spec_id: null,
		current_raw_state: 'STANDBY_Z',
		current_tier: 'sleep',
		last_state_change: 1_770_000_000,
		last_seen_at: 1_770_000_000,
		present: true,
		wake_count_today: 3,
		wake_count_7d: 9,
		profile: GENERIC_PROFILE,
		...p,
	};
}

beforeEach(() => {
	vi.restoreAllMocks();
	useStore.getState().setDrives([]);
});

describe('the State column', () => {
	test('names every tier the server can store', async () => {
		vi.spyOn(api, 'getDisks').mockResolvedValue([
			disk({ id: 1, current_tier: 'spinning' }),
			disk({ id: 2, current_tier: 'low_power' }),
			disk({ id: 3, current_tier: 'sleep' }),
			// #204. Absent from the UI's Tier union until this branch, which let the
			// lookup table typecheck with no entry for it and render a bare dot.
			disk({ id: 4, current_tier: 'unreadable' }),
			disk({ id: 5, current_tier: 'unsupported' }),
		]);

		render(<Drives />);

		await waitFor(() => expect(screen.getByText('Spinning')).toBeInTheDocument());
		expect(screen.getByText('Low Power')).toBeInTheDocument();
		expect(screen.getByText('Asleep')).toBeInTheDocument();
		expect(screen.getByText('Unreadable')).toBeInTheDocument();
		expect(screen.getByText('Not supported')).toBeInTheDocument();
	});

	// #356: a SAS drive's power state is never read, so it must not claim either.
	test('a non-ATA drive reads as not supported, with the reason and the tracking issue', async () => {
		vi.spyOn(api, 'getDisks').mockResolvedValue([
			disk({ current_tier: 'unsupported', current_raw_state: 'UNSUPPORTED' }),
		]);

		render(<Drives />);

		await waitFor(() => expect(screen.getByText('Not supported')).toBeInTheDocument());
		expect(screen.getByText(/SAS\/Other · power state not supported yet/)).toBeInTheDocument();
		expect(screen.getByRole('link', { name: '#355' })).toHaveAttribute(
			'href',
			'https://github.com/justo/spinwatch/issues/355',
		);
		expect(screen.queryByText('Asleep')).not.toBeInTheDocument();
		expect(screen.queryByText('Spinning')).not.toBeInTheDocument();
	});

	// #286: the row kept rendering the last tier the drive was seen in, so a
	// drive that had been out of the machine for a day read "Spinning" beside an
	// alert on the same page saying it was missing.
	test('a drive the probe no longer reports reads as missing, not as its last state', async () => {
		vi.spyOn(api, 'getDisks').mockResolvedValue([
			disk({ id: 1, current_tier: 'spinning', present: false, last_seen_at: 1_770_000_000 }),
		]);

		render(<Drives />);

		await waitFor(() => expect(screen.getByText('Missing')).toBeInTheDocument());
		expect(screen.queryByText('Spinning')).not.toBeInTheDocument();
	});

	test('the card counts what is missing alongside the total', async () => {
		vi.spyOn(api, 'getDisks').mockResolvedValue([disk({ id: 1 }), disk({ id: 2, present: false })]);

		render(<Drives />);

		await waitFor(() => expect(screen.getByText('2 drives · 1 missing')).toBeInTheDocument());
	});

	test('a drive that has never been observed does not read as asleep', async () => {
		vi.spyOn(api, 'getDisks').mockResolvedValue([disk({ current_tier: null, current_raw_state: null })]);

		render(<Drives />);

		await waitFor(() => expect(screen.getByText('No Data')).toBeInTheDocument());
		expect(screen.queryByText('Asleep')).not.toBeInTheDocument();
	});
});

describe('live updates (#528)', () => {
	test('a state change over SSE shows without a reload', async () => {
		vi.spyOn(api, 'getDisks').mockResolvedValue([disk({ id: 1, current_tier: 'sleep' })]);
		useStore.getState().setDrives([disk({ id: 1, current_tier: 'sleep' })]); // App's loadDrives
		render(<Drives />);
		await screen.findByText('Asleep');

		act(() => useStore.getState().updateDrive({ id: 1, current_tier: 'spinning' }));
		expect(await screen.findByText('Spinning')).toBeInTheDocument();
	});
});

describe('the fetch refreshes the store (#528)', () => {
	test('a drive pulled since the app loaded reads as missing', async () => {
		useStore.getState().setDrives([disk({ id: 1, present: true, current_tier: 'spinning' })]);
		vi.spyOn(api, 'getDisks').mockResolvedValue([disk({ id: 1, present: false, current_tier: 'spinning' })]);
		render(<Drives />);
		expect(await screen.findByText('Missing')).toBeInTheDocument();
	});
});
