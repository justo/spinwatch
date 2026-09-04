import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import Drives from './Drives';
import { api } from '../api';
import type { Disk } from '../api';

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
		wake_count_today: 3,
		wake_count_7d: 9,
		...p,
	};
}

beforeEach(() => {
	vi.restoreAllMocks();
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
		]);

		render(<Drives />);

		await waitFor(() => expect(screen.getByText('Spinning')).toBeInTheDocument());
		expect(screen.getByText('Low Power')).toBeInTheDocument();
		expect(screen.getByText('Asleep')).toBeInTheDocument();
		expect(screen.getByText('Unreadable')).toBeInTheDocument();
	});

	test('a drive that has never been observed does not read as asleep', async () => {
		vi.spyOn(api, 'getDisks').mockResolvedValue([disk({ current_tier: null, current_raw_state: null })]);

		render(<Drives />);

		await waitFor(() => expect(screen.getByText('No Data')).toBeInTheDocument());
		expect(screen.queryByText('Asleep')).not.toBeInTheDocument();
	});
});
