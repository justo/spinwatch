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
	useStore.getState().setView('g', { start: 1_000_000, end: 4_600_000, follow: false });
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

	test('a refetch that drops the hovered row clears its highlight', async () => {
		const spy = vi.spyOn(api, 'getWakeCauses').mockResolvedValue([cause()]);
		show();
		fireEvent.pointerEnter((await screen.findByText('middlewared')).closest('tr')!);

		spy.mockResolvedValue([cause({ process: 'smbd' })]);
		useStore.getState().setView('g', { start: 2_000_000, end: 9_200_000 });
		await screen.findByText('smbd');
		expect(useStore.getState().causeHighlight.g).toBeNull();
	});

	test('keeps the header on the window its rows were counted for', async () => {
		const spy = vi.spyOn(api, 'getWakeCauses').mockResolvedValue([cause()]);
		show();
		await screen.findByText('middlewared');

		let resolve!: (rows: WakeCause[]) => void;
		spy.mockReturnValue(new Promise(r => (resolve = r)));
		useStore.getState().setView('g', { start: 1_000_000, end: 8_200_000 });
		await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
		expect(screen.getByText('VISIBLE · 1h')).toBeInTheDocument();

		resolve([cause()]);
		await screen.findByText('VISIBLE · 2h');
	});

	test('a failed fetch says so instead of reporting no wakes', async () => {
		vi.spyOn(api, 'getWakeCauses').mockRejectedValue(new Error('boom'));
		show();
		await screen.findByText('Could not load wake causes.');
		expect(screen.queryByText(/No attributed wakes/)).not.toBeInTheDocument();
	});

	test('a following window asks at most once a minute', async () => {
		const spy = vi.spyOn(api, 'getWakeCauses').mockResolvedValue([cause()]);
		useStore.getState().setView('g', { start: 10_000, end: 3_610_000, follow: true });
		show();
		await waitFor(() => expect(spy).toHaveBeenCalledWith({ from: 60, to: 3660 }, expect.anything()));

		useStore.getState().setView('g', { start: 40_000, end: 3_640_000, follow: true });
		await new Promise(r => setTimeout(r, 400));
		expect(spy).toHaveBeenCalledTimes(1);

		useStore.getState().setView('g', { start: 70_000, end: 3_670_000, follow: true });
		await waitFor(() => expect(spy).toHaveBeenLastCalledWith({ from: 120, to: 3720 }, expect.anything()));
	});
});
