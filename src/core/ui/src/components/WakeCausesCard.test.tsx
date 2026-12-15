import { describe, test, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { WakeCausesCard } from './WakeCausesCard';
import { api } from '../api';
import type { WakeCause, WakeCauses } from '../api';
import { useStore } from '../store';
import { TimeFormatProvider } from '../hooks/useTimeFormat';

function cause(p: Partial<WakeCause> = {}): WakeCause {
	return {
		process: 'middlewared',
		source: 'process',
		wakes: 12,
		read_misses: 6,
		likely_writers: 6,
		txg_contributors: 0,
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
			<TimeFormatProvider>
				<WakeCausesCard group="g" />
			</TimeFormatProvider>
		</MemoryRouter>,
	);
}

beforeEach(() => {
	vi.restoreAllMocks();
	localStorage.removeItem('timeFormat');
	useStore.getState().setView('g', { start: 1_000_000, end: 4_600_000, follow: false });
	useStore.getState().setCauseHighlight('g', null);
});

describe('WakeCausesCard', () => {
	test('a cause with an identity links to that process page', async () => {
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue(summary(cause({ wakes: 38, likely_writers: 32 })));
		show();

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		expect(screen.getByRole('link', { name: 'middlewared' })).toHaveAttribute('href', '/processes/42');
		fireEvent.click(screen.getByRole('button', { name: 'Wake evidence for middlewared, 38 wakes' }));
		const evidence = screen.getByRole('dialog', { name: 'Wake evidence' });
		expect(evidence).toHaveTextContent('6 read misses');
		expect(evidence).toHaveTextContent('32 likely writer matches');
		expect(evidence).toHaveTextContent('0 verified TXG contributions');
	});

	test('a late verification refreshes the open breakdown without changing the total', async () => {
		const read = vi
			.spyOn(api, 'getWakeCauses')
			.mockResolvedValueOnce(summary(cause()))
			.mockResolvedValue(summary(cause({ likely_writers: 5, txg_contributors: 1 })));
		show();
		fireEvent.click(await screen.findByRole('button', { name: 'Wake evidence for middlewared, 12 wakes' }));
		expect(screen.getByRole('dialog')).toHaveTextContent('6 likely writer matches');
		act(() =>
			useStore.getState().setLatestWakeEvent({ id: 32, attribution_updated: true } as import('../api').WakeEvent),
		);
		await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('1 verified TXG contribution'));
		expect(screen.getByRole('dialog')).toHaveTextContent('5 likely writer matches');
		expect(read).toHaveBeenCalledTimes(2);
		act(() => useStore.setState({ latestWakeEvent: null }));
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
		const link = screen.getByRole('link', { name: 'ZFS scrub' });
		expect(link).toHaveAttribute('href', '/processes/zfs:ZFS%20scrub');
		expect(link.closest('td')).toHaveTextContent(/^ZFS scrub$/);
	});

	test('a process cause with no identity is inert text, not a dead link', async () => {
		// Nothing to open, and a dead control is worse than an obviously inert label.
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue(
			summary(cause({ process: 'smbd', source: 'process', identity_id: null, identity_count: 0 })),
		);
		show();

		await waitFor(() => expect(screen.getByText('smbd')).toBeInTheDocument());
		expect(screen.queryByRole('link', { name: 'smbd' })).not.toBeInTheDocument();
	});

	test('shows just the cause name alongside its wake totals', async () => {
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue(summary(cause({ process: 'smbd', wakes: 27, identity_id: 51 })));
		show();

		const link = await screen.findByRole('link', { name: 'smbd' });
		expect(link).toHaveAttribute('href', '/processes/51');
		const row = link.closest('tr')!;
		expect(row.cells[0]).toHaveTextContent(/^smbd$/);
		expect(row.cells[1]).toHaveTextContent(/^27$/);
	});

	test("asks for the timeline's visible window, and follows it", async () => {
		const spy = vi.spyOn(api, 'getWakeCauses').mockResolvedValue(summary(cause()));
		show();
		await waitFor(() => expect(spy).toHaveBeenCalledWith({ from: 1000, to: 4600 }, expect.anything()));

		useStore.getState().setView('g', { start: 2_000_000, end: 9_200_000 });
		await waitFor(() => expect(spy).toHaveBeenLastCalledWith({ from: 2000, to: 9200 }, expect.anything()));
	});

	test('excludes seconds just outside a pinned window with fractional edges', async () => {
		const spy = vi.spyOn(api, 'getWakeCauses').mockResolvedValue(summary());
		useStore.getState().setView('g', { start: 1_000_001, end: 4_600_999 });
		show();
		await waitFor(() => expect(spy).toHaveBeenCalledWith({ from: 1001, to: 4600 }, expect.anything()));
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

	test('formats the last wake using the selected local clock format', async () => {
		const hour12 = !Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12;
		localStorage.setItem('timeFormat', hour12 ? '12h' : '24h');
		const at = new Date(2026, 0, 5, 17, 42, 13);
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue(summary(cause({ last_wake_at: at.getTime() / 1000 })));
		show();

		const time = await screen.findByTitle(/^tank · /);
		expect(time).toHaveTextContent(at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12 }));
		expect(time).toHaveAttribute(
			'title',
			`tank · ${at.toLocaleString(undefined, {
				dateStyle: 'medium',
				timeStyle: 'long',
				hour12,
			})}`,
		);
	});

	test('hovering a row highlights its cause on the timeline', async () => {
		vi.spyOn(api, 'getWakeCauses').mockResolvedValue(summary(cause()));
		show();
		const row = (await screen.findByText('middlewared')).closest('tr')!;

		fireEvent.pointerEnter(row);
		expect(useStore.getState().causeHighlight.g).toEqual({ process: 'middlewared', source: 'process' });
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

	test('keeps the counts with the last loaded data on error and refreshes both on retry', async () => {
		const spy = vi.spyOn(api, 'getWakeCauses').mockResolvedValue({
			rows: [cause()],
			total_wakes: 13,
			attributed_wakes: 12,
		});
		show();
		await screen.findByText('13 pool wakes');

		spy.mockRejectedValueOnce(new Error('boom')).mockResolvedValue({
			rows: [],
			total_wakes: 3,
			attributed_wakes: 0,
		});
		act(() => useStore.getState().setView('g', { start: 2_000_000, end: 9_200_000 }));
		await screen.findByText(/Showing last loaded data/);
		expect(screen.getByText('middlewared')).toBeInTheDocument();
		expect(screen.getByText('13 pool wakes')).toBeInTheDocument();
		expect(screen.getByText('1 unattributed')).toBeInTheDocument();

		fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(await screen.findByText('3 pool wakes')).toBeInTheDocument();
		expect(screen.getByText('3 unattributed')).toBeInTheDocument();
		expect(screen.getByText('No attributed wakes in this period.')).toBeInTheDocument();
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
