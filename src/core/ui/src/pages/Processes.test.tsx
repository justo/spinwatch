import { describe, test, expect, vi, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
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
		read_seconds: 0,
		write_seconds: 0,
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

afterEach(() => vi.restoreAllMocks());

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

	test('shows read and write activity as durations, sortable and explained', async () => {
		vi.spyOn(api, 'listProcessGroups').mockResolvedValue([
			row({ name: 'rsync', read_seconds: 45, write_seconds: 11_100 }),
			row({ name: 'smbd', read_seconds: 720 }),
		]);
		render(
			<MemoryRouter>
				<Processes />
			</MemoryRouter>,
		);
		await screen.findByRole('link', { name: 'rsync' });
		expect(screen.getByRole('cell', { name: '45s' })).toBeInTheDocument();
		expect(screen.getByRole('cell', { name: '3h 05m' })).toBeInTheDocument();
		const user = userEvent.setup();

		await user.click(screen.getByRole('button', { name: /^Read activity/ }));
		expect(names()).toEqual(['smbd', 'rsync']);
		await user.click(screen.getByRole('button', { name: /^Write activity/ }));
		expect(names()).toEqual(['rsync', 'smbd']);

		await user.click(screen.getByRole('button', { name: 'About read activity' }));
		expect(screen.getByRole('dialog', { name: 'read activity' })).toHaveTextContent(
			"How long this process was seen reading files on a pool, in whole seconds; each pool counts separately. Copies of a program running at once in one service count once, but a process name shared by several services adds up theirs, so its total can exceed the time elapsed. It's time, not data volume: reads served from the ZFS cache count too.",
		);
		expect(names()).toEqual(['rsync', 'smbd']);
	});

	test('the write explanation leaves out the cached-reads clause', async () => {
		vi.spyOn(api, 'listProcessGroups').mockResolvedValue(ROWS);
		render(
			<MemoryRouter>
				<Processes />
			</MemoryRouter>,
		);
		await userEvent.click(await screen.findByRole('button', { name: 'About write activity' }));
		const dialog = screen.getByRole('dialog', { name: 'write activity' });
		expect(dialog).toHaveTextContent('seen writing files');
		expect(dialog).not.toHaveTextContent('ZFS cache');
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
