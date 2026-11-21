import { describe, test, expect, vi, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { api, type IdentityListItem } from '../api';
import Processes from './Processes';

function row(p: Partial<IdentityListItem>): IdentityListItem {
	return {
		id: 1,
		process: 'proc',
		raw_process: 'proc',
		container_name: '',
		compose_project: '',
		compose_service: '',
		first_seen: 1_700_000_000,
		last_seen: 1_700_000_000,
		wakes: 0,
		sessions: 0,
		reads: 0,
		writes: 0,
		pools: [],
		program: null,
		...p,
	};
}

const ROWS = [
	row({ id: 1, process: 'rsync', wakes: 3, last_seen: 1_700_000_100 }),
	row({
		id: 2,
		process: 'middlewared',
		wakes: 9,
		last_seen: 1_700_000_050,
		program: { id: 'mw', label: 'TrueNAS middleware' },
	}),
	row({
		id: 3,
		process: 'smbd',
		wakes: 0,
		last_seen: 1_700_000_900,
		compose_project: 'ix-foobar',
		compose_service: 'web',
	}),
];

const names = () =>
	screen
		.getAllByRole('row')
		.slice(1)
		.map(r => within(r).getAllByRole('cell')[0]!.textContent);

afterEach(() => vi.restoreAllMocks());

describe('Processes page', () => {
	test('lists every process by most wakes, each linking to its page', async () => {
		vi.spyOn(api, 'listIdentities').mockResolvedValue(ROWS);
		render(
			<MemoryRouter>
				<Processes />
			</MemoryRouter>,
		);
		expect(await screen.findByRole('link', { name: 'middlewared' })).toHaveAttribute('href', '/processes/2');
		expect(names()).toEqual(['middlewared', 'rsync', 'smbd']);
		expect(screen.getByRole('columnheader', { name: /Wakes/ })).toHaveAttribute('aria-sort', 'descending');
	});

	test('a header sorts by its column, and a second click reverses it', async () => {
		vi.spyOn(api, 'listIdentities').mockResolvedValue(ROWS);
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
		vi.spyOn(api, 'listIdentities').mockResolvedValue(ROWS);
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
