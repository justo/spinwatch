import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { WakeCausesCard } from './WakeCausesCard';
import { api } from '../api';
import type { WakeCause } from '../api';
import { useStore } from '../store';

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

function show() {
	render(
		<MemoryRouter>
			<WakeCausesCard group="g" />
		</MemoryRouter>,
	);
}

beforeEach(() => {
	vi.restoreAllMocks();
	useStore.getState().setView('g', { start: 1_000_000, end: 4_600_000 });
	useStore.getState().setCauseHighlight('g', null);
});

describe('WakeCausesCard', () => {
	test('a cause with an identity links to that process page', async () => {
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue([cause()]);
		show();

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		expect(screen.getByRole('link', { name: 'middlewared' })).toHaveAttribute('href', '/processes/42');
	});

	test('passes the identity count through, so the page can qualify itself', async () => {
		// A cause is grouped by process *name*; several processes can share one.
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue([cause({ identity_id: 42, identity_count: 3 })]);
		show();

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		expect(screen.getByRole('link', { name: 'middlewared' })).toHaveAttribute('href', '/processes/42?siblings=3');
	});

	test('a non-file cause has no identity but still has a page (#210)', async () => {
		// ZFS and txg causes capture no /proc facts, so they are keyed by what they
		// were recorded as rather than by an identity.
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue([
			cause({ process: 'ZFS scrub', source: 'zfs', identity_id: null, identity_count: 0 }),
		]);
		show();

		await waitFor(() => expect(screen.getByText('ZFS scrub')).toBeInTheDocument());
		expect(screen.getByRole('link', { name: 'ZFS scrub' })).toHaveAttribute('href', '/processes/zfs:ZFS%20scrub');
	});

	test('a file cause with no identity is inert text, not a dead link', async () => {
		// A wake recorded before identities existed (#78): nothing to open, and a
		// dead control is worse than an obviously inert label.
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue([
			cause({ process: 'smbd', source: 'file', identity_id: null, identity_count: 0 }),
		]);
		show();

		await waitFor(() => expect(screen.getByText('smbd')).toBeInTheDocument());
		expect(screen.queryByRole('link', { name: 'smbd' })).not.toBeInTheDocument();
	});

	test("asks for the timeline's visible window, and follows it", async () => {
		const spy = vi.spyOn(api, 'getWakeCauses').mockResolvedValue([cause()]);
		show();
		await waitFor(() => expect(spy).toHaveBeenCalledWith({ from: 1000, to: 4600 }, expect.anything()));

		useStore.getState().setView('g', { start: 2_000_000, end: 9_200_000 });
		await waitFor(() => expect(spy).toHaveBeenLastCalledWith({ from: 2000, to: 9200 }, expect.anything()));
	});

	test('hovering a row highlights its cause on the timeline', async () => {
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue([cause()]);
		show();
		const row = (await screen.findByText('middlewared')).closest('tr')!;

		fireEvent.pointerEnter(row);
		expect(useStore.getState().causeHighlight.g).toEqual({ process: 'middlewared', source: 'file' });
		fireEvent.pointerLeave(row);
		expect(useStore.getState().causeHighlight.g).toBeNull();
	});
});
