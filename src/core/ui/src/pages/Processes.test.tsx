import { describe, test, expect, vi, afterEach } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { api, type ProcessGroupItem } from '../api';
import Processes from './Processes';

function row(p: Partial<ProcessGroupItem>): ProcessGroupItem {
	return {
		name: 'proc',
		members: 1,
		raw_processes: ['proc'],
		apps: [],
		first_seen: 1_700_000_000,
		last_seen: 1_700_000_000,
		wakes: 0,
		sessions: 0,
		reads: 0,
		writes: 0,
		pools: [],
		programs: [],
		...p,
	};
}

const ROWS = [
	row({ name: 'rsync', wakes: 3, last_seen: 1_700_000_100 }),
	row({
		name: 'middlewared',
		wakes: 9,
		last_seen: 1_700_000_050,
		programs: [{ id: 'mw', label: 'TrueNAS middleware' }],
	}),
	row({
		name: 'smbd',
		members: 3,
		raw_processes: ['smbd[192.0.2.1]', 'smbd[192.0.2.2]', 'smbd[192.0.2.3]'],
		wakes: 0,
		last_seen: 1_700_000_900,
		apps: [
			{ container_name: 'foobar-web-1', compose_project: 'ix-foobar', compose_service: 'web' },
			{ container_name: 'foobar-web-2', compose_project: 'ix-foobar', compose_service: 'web' },
		],
	}),
];

const names = () =>
	screen
		.getAllByRole('row')
		.slice(1)
		.map(r => within(within(r).getAllByRole('cell')[0]!).getByRole('link').textContent);

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('Processes page', () => {
	test('lists one row per process name by most wakes, each linking to its page', async () => {
		vi.spyOn(api, 'listProcessGroups').mockResolvedValue(ROWS);
		render(
			<MemoryRouter>
				<Processes />
			</MemoryRouter>,
		);
		expect(await screen.findByRole('link', { name: 'middlewared' })).toHaveAttribute(
			'href',
			'/processes/name/middlewared',
		);
		expect(names()).toEqual(['middlewared', 'rsync', 'smbd']);
		expect(screen.getByText('×3')).toBeInTheDocument();
		expect(screen.getByText('Foobar / web')).toBeInTheDocument();
		expect(screen.getByRole('columnheader', { name: /Wakes/ })).toHaveAttribute('aria-sort', 'descending');
	});

	test('a header sorts by its column, and a second click reverses it', async () => {
		vi.spyOn(api, 'listProcessGroups').mockResolvedValue(ROWS);
		render(
			<MemoryRouter>
				<Processes />
			</MemoryRouter>,
		);
		await screen.findByRole('link', { name: 'rsync' });
		const user = userEvent.setup();

		await user.click(screen.getByRole('button', { name: /Last seen/ }));
		expect(names()).toEqual(['smbd', 'rsync', 'middlewared']);

		await user.click(screen.getByRole('button', { name: /Process/ }));
		expect(names()).toEqual(['middlewared', 'rsync', 'smbd']);
		await user.click(screen.getByRole('button', { name: /Process/ }));
		expect(names()).toEqual(['smbd', 'rsync', 'middlewared']);
	});

	test('the sort is remembered for the next visit', async () => {
		vi.spyOn(api, 'listProcessGroups').mockResolvedValue(ROWS);
		const page = (
			<MemoryRouter>
				<Processes />
			</MemoryRouter>
		);
		const first = render(page);
		await screen.findByRole('link', { name: 'rsync' });
		await userEvent.click(screen.getByRole('button', { name: /Last seen/ }));
		await userEvent.click(screen.getByRole('button', { name: /Last seen/ }));
		first.unmount();

		render(page);
		await screen.findByRole('link', { name: 'rsync' });
		expect(screen.getByRole('columnheader', { name: /Last seen/ })).toHaveAttribute('aria-sort', 'ascending');
		expect(names()).toEqual(['middlewared', 'rsync', 'smbd']);
	});

	test.each(['{"key":"gone","dir":1}', '5', 'null'])(
		'an unusable stored sort falls back to wakes: %s',
		async stored => {
			localStorage.setItem('spinwatch:processes:sort', stored);
			vi.spyOn(api, 'listProcessGroups').mockResolvedValue(ROWS);
			render(
				<MemoryRouter>
					<Processes />
				</MemoryRouter>,
			);
			await screen.findByRole('link', { name: 'rsync' });
			expect(screen.getByRole('columnheader', { name: /Wakes/ })).toHaveAttribute('aria-sort', 'descending');
		},
	);

	test('an empty column sorts last whichever way it is sorted', async () => {
		vi.spyOn(api, 'listProcessGroups').mockResolvedValue(ROWS);
		render(
			<MemoryRouter>
				<Processes />
			</MemoryRouter>,
		);
		await screen.findByRole('link', { name: 'rsync' });
		const user = userEvent.setup();
		await user.click(screen.getByRole('button', { name: /Recognised as/ }));
		expect(names()[0]).toBe('middlewared');
		await user.click(screen.getByRole('button', { name: /Recognised as/ }));
		expect(names()[0]).toBe('middlewared');
	});
});

test('retries a rejected processes read before showing the list', async () => {
	vi.spyOn(api, 'listProcessGroups').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(ROWS);
	render(
		<MemoryRouter>
			<Processes />
		</MemoryRouter>,
	);
	expect(await screen.findByRole('alert')).toHaveTextContent('Could not load processes');
	expect(screen.queryByText('No processes seen yet.')).toBeNull();
	await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
	expect(await screen.findByRole('link', { name: 'rsync' })).toBeInTheDocument();
});

describe('time range', () => {
	const at = (path: string) =>
		render(
			<MemoryRouter initialEntries={[path]}>
				<Processes />
			</MemoryRouter>,
		);

	test('starts at all time, and a preset asks for its window and names it', async () => {
		const list = vi.spyOn(api, 'listProcessGroups').mockResolvedValue(ROWS);
		at('/processes');
		expect(await screen.findByText('3 processes · all retained history')).toBeInTheDocument();
		expect(screen.getByRole('radio', { name: 'All time' })).toBeChecked();
		expect(list).toHaveBeenLastCalledWith({}, expect.anything());

		list.mockResolvedValue([]);
		await userEvent.click(screen.getByRole('radio', { name: 'Last 24 h' }));
		expect(await screen.findByText('No processes seen in this range.')).toBeInTheDocument();
		expect(screen.getByText('0 processes · last 24 h')).toBeInTheDocument();
		const { from, to } = list.mock.lastCall![0]!;
		expect(Math.abs(Date.now() / 1000 - 86_400 - from!)).toBeLessThan(5);
		expect(to).toBeUndefined();
	});

	test('the range picked here is remembered apart from the other pages', async () => {
		localStorage.setItem('spinwatch:range:events', '"year"');
		vi.spyOn(api, 'listProcessGroups').mockResolvedValue(ROWS);
		const first = at('/processes');
		expect(await screen.findByRole('radio', { name: 'All time' })).toBeChecked();
		await userEvent.click(screen.getByRole('radio', { name: 'Month' }));
		first.unmount();
		at('/processes');
		expect(await screen.findByRole('radio', { name: 'Month' })).toBeChecked();
	});

	test('dates in the URL ask for whole local days', async () => {
		const list = vi.spyOn(api, 'listProcessGroups').mockResolvedValue(ROWS);
		at('/processes?from=2025-06-04&to=2025-06-11');
		await screen.findByRole('link', { name: 'rsync' });
		expect(list).toHaveBeenCalledWith(
			{ from: +new Date(2025, 5, 4) / 1000, to: +new Date(2025, 5, 11) / 1000 },
			expect.anything(),
		);
	});

	test.each([
		['a rolling range follows the clock', '?range=24h', 2],
		['a finished range is read once', '?from=2025-06-04&to=2025-06-11', 1],
	])('%s', async (_, search, reads) => {
		vi.useFakeTimers();
		const list = vi.spyOn(api, 'listProcessGroups').mockResolvedValue(ROWS);
		at('/processes' + search);
		await act(() => vi.advanceTimersByTimeAsync(61_000));
		expect(list).toHaveBeenCalledTimes(reads);
		if (reads === 2) expect(list.mock.calls[1]![0]!.from! - list.mock.calls[0]![0]!.from!).toBe(60);
	});

	test('dates that cannot be read are refused without a request', () => {
		const list = vi.spyOn(api, 'listProcessGroups').mockResolvedValue(ROWS);
		at('/processes?from=2025-02-30&to=2025-03-04');
		expect(screen.getByRole('alert')).toHaveTextContent('Choose a valid date range');
		expect(list).not.toHaveBeenCalled();
	});
});
