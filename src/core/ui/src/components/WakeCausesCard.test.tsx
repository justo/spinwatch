import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WakeCausesCard } from './WakeCausesCard';
import { useStore } from '../store';
import { api } from '../api';
import type { WakeCause } from '../api';

function cause(p: Partial<WakeCause> = {}): WakeCause {
	return {
		process: 'middlewared',
		source: 'file',
		wakes: 12,
		peak: 4,
		identity_id: 42,
		identity_count: 1,
		...p,
	};
}

beforeEach(() => {
	vi.restoreAllMocks();
	useStore.getState().closeIdentity();
});

describe('WakeCausesCard', () => {
	test('a cause with an identity opens the detail panel', async () => {
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue([cause()]);
		render(<WakeCausesCard />);

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		await userEvent.click(screen.getByText('middlewared'));

		expect(useStore.getState().selectedDetail).toEqual({ kind: 'identity', id: 42, siblingCount: 1 });
	});

	test('passes the identity count through, so the panel can qualify itself', async () => {
		// A cause is grouped by process *name*; several identities can share one.
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue([cause({ identity_id: 42, identity_count: 3 })]);
		render(<WakeCausesCard />);

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		await userEvent.click(screen.getByText('middlewared'));

		expect(useStore.getState().selectedDetail).toEqual({ kind: 'identity', id: 42, siblingCount: 3 });
	});

	test('a cause with no identity is inert text, not a dead control', async () => {
		// ZFS and txg causes capture no /proc facts, so there is nothing to open.
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue([
			cause({ process: 'ZFS scrub', source: 'zfs', identity_id: null, identity_count: 0 }),
		]);
		render(<WakeCausesCard />);

		await waitFor(() => expect(screen.getByText('ZFS scrub')).toBeInTheDocument());
		expect(screen.queryByRole('button', { name: 'ZFS scrub' })).not.toBeInTheDocument();

		await userEvent.click(screen.getByText('ZFS scrub'));
		expect(useStore.getState().selectedDetail).toBeNull();
	});
});
