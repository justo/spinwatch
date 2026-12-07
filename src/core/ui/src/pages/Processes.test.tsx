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
