import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { WakeCausesCard } from './WakeCausesCard';
import { api } from '../api';
import type { WakeCause, WakeCauses } from '../api';
import { useStore } from '../store';

function cause(p: Partial<WakeCause> = {}): WakeCause {
	return {
		process: 'middlewared',
		source: 'file',
		wakes: 12,
		last_wake_at: 4500,
		last_wake_pool: 'tank',
		identity_id: 42,
		identity_count: 1,
		...p,
	};
}

function summary(...rows: WakeCause[]): WakeCauses {
	const wakes = rows.reduce((total, row) => total + row.wakes, 0);
	return { rows, total_wakes: wakes, attributed_wakes: wakes };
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
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue(summary(cause()));
		show();

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		expect(screen.getByRole('link', { name: 'middlewared' })).toHaveAttribute('href', '/processes/42');
	});

	test('links to every process under the name when the server names it (#573)', async () => {
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue(
			summary(cause({ identity_id: 42, identity_count: 3, group_name: 'middlewared' })),
		);
		show();

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		expect(screen.getByRole('link', { name: 'middlewared' })).toHaveAttribute('href', '/processes/name/middlewared');
	});

	test('a non-file cause has no identity but still has a page (#210)', async () => {
		// ZFS and txg causes capture no /proc facts, so they are keyed by what they
		// were recorded as rather than by an identity.
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue(
			summary(cause({ process: 'ZFS scrub', source: 'zfs', identity_id: null, identity_count: 0 })),
		);
		show();

		await waitFor(() => expect(screen.getByText('ZFS scrub')).toBeInTheDocument());
		expect(screen.getByRole('link', { name: 'ZFS scrub' })).toHaveAttribute('href', '/processes/zfs:ZFS%20scrub');
	});

	test('a file cause with no identity is inert text, not a dead link', async () => {
		// A wake recorded before identities existed (#78): nothing to open, and a
		// dead control is worse than an obviously inert label.
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue(
			summary(cause({ process: 'smbd', source: 'file', identity_id: null, identity_count: 0 })),
		);
		show();

		await waitFor(() => expect(screen.getByText('smbd')).toBeInTheDocument());
		expect(screen.queryByRole('link', { name: 'smbd' })).not.toBeInTheDocument();
	});

	test("asks for the timeline's visible window, and follows it", async () => {
		const spy = vi.spyOn(api, 'getWakeCauses').mockResolvedValue(summary(cause()));
		show();
		await waitFor(() => expect(spy).toHaveBeenCalledWith({ from: 1000, to: 4600 }, expect.anything()));

		useStore.getState().setView('g', { start: 2_000_000, end: 9_200_000 });
		await waitFor(() => expect(spy).toHaveBeenLastCalledWith({ from: 2000, to: 9200 }, expect.anything()));
	});

	test('shows the last wake and the share of all attributed wakes', async () => {
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue({
			rows: [cause()],
			total_wakes: 50,
			attributed_wakes: 40,
		});
		show();

		expect(await screen.findByText('30%')).toBeInTheDocument();
		expect(screen.getByText('50 pool wakes')).toBeInTheDocument();
		expect(screen.getByText('10 unattributed')).toBeInTheDocument();
		const lastWake = screen.getByTitle(/^tank · /);
		expect(lastWake).toHaveAttribute('datetime', '1970-01-01T01:15:00.000Z');
	});

	test('hovering a row highlights its cause on the timeline', async () => {
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue(summary(cause()));
		show();
		const row = (await screen.findByText('middlewared')).closest('tr')!;

		fireEvent.pointerEnter(row);
		expect(useStore.getState().causeHighlight.g).toEqual({ process: 'middlewared', source: 'file' });
		fireEvent.pointerLeave(row);
		expect(useStore.getState().causeHighlight.g).toBeNull();
	});

	test('a refetch that drops the hovered row clears its highlight', async () => {
		const spy = vi.spyOn(api, 'getWakeCauses').mockResolvedValue(summary(cause()));
		show();
		fireEvent.pointerEnter((await screen.findByText('middlewared')).closest('tr')!);

		spy.mockResolvedValue(summary(cause({ process: 'smbd' })));
		useStore.getState().setView('g', { start: 2_000_000, end: 9_200_000 });
		await screen.findByText('smbd');
		expect(useStore.getState().causeHighlight.g).toBeNull();
	});

	test('keeps the header on the window its rows were counted for', async () => {
		const spy = vi.spyOn(api, 'getWakeCauses').mockResolvedValue(summary(cause()));
		show();
		await screen.findByText('middlewared');

		let resolve!: (value: WakeCauses) => void;
		spy.mockReturnValue(new Promise(r => (resolve = r)));
		useStore.getState().setView('g', { start: 1_000_000, end: 8_200_000 });
		await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
		expect(screen.getByText('VISIBLE · 1h')).toBeInTheDocument();

		resolve(summary(cause()));
		await screen.findByText('VISIBLE · 2h');
	});

	test('a failed fetch says so instead of reporting no wakes', async () => {
		vi.spyOn(api, 'getWakeCauses').mockRejectedValue(new Error('boom'));
		show();
		await screen.findByText('Could not load wake causes.');
		expect(screen.queryByText(/No attributed wakes/)).not.toBeInTheDocument();
	});

	test('a following window asks at most once a minute', async () => {
		const spy = vi.spyOn(api, 'getWakeCauses').mockResolvedValue(summary(cause()));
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
