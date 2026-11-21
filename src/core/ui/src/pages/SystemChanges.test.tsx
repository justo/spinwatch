import { describe, test, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import SystemChanges from './SystemChanges';
import { Sidebar } from '../components/Sidebar';
import { api } from '../api';
import { remedyFixture } from '../test/remedyFixture';
import {
	resetSystemChangesEnabledForTests,
	setSystemChangesEnabled,
	systemChangesEnabledForTests as useSystemChangesEnabledValue,
} from '../hooks/useSystemChangesEnabled';

vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ status: null, logout: () => {} }) }));

beforeEach(() => {
	vi.restoreAllMocks();
	resetSystemChangesEnabledForTests();
});

const page = () =>
	render(
		<MemoryRouter>
			<SystemChanges />
		</MemoryRouter>,
	);

describe('Patches page', () => {
	test('shows an offered remedy as a card', async () => {
		vi.spyOn(api, 'getRemedies').mockResolvedValue({ enabled: true, remedies: [remedyFixture()] });
		const { container } = page();
		await waitFor(() => expect(container.querySelector('[data-remedy="truenas-spindown"]')).not.toBeNull());
		expect(screen.queryByText(/Nothing is offered/)).not.toBeInTheDocument();
	});

	test('nothing offered: says so, and keeps the remedy it is watching for out of the way', async () => {
		vi.spyOn(api, 'getRemedies').mockResolvedValue({
			enabled: true,
			remedies: [remedyFixture({ offered: false, not_offered: 'No drive.', evidence: [], diy: null })],
		});
		const { container } = page();
		await waitFor(() => expect(screen.getByText(/Nothing is offered right now/)).toBeInTheDocument());
		expect(container.querySelector('details.sw-remedies__watching')).not.toBeNull();
		expect(container.querySelector('[data-artefact]')).toBeNull();
	});

	test('a fix in effect stays on the page after its evidence goes away', async () => {
		vi.spyOn(api, 'getRemedies').mockResolvedValue({
			enabled: true,
			remedies: [
				remedyFixture({
					offered: false,
					not_offered: 'No drive.',
					evidence: [],
					status: { state: 'applied_by_hand', summary: 'In effect.', facts: [], in_effect: null, confirmed: false },
				}),
			],
		});
		const { container } = page();
		await waitFor(() => expect(container.querySelector('[data-remedy]')).not.toBeNull());
		expect(container.querySelector('details.sw-remedies__watching')).toBeNull();
		expect(screen.queryByText(/Nothing is offered/)).not.toBeInTheDocument();
	});

	test('switched off in Settings: points there and renders no remedy', async () => {
		vi.spyOn(api, 'getRemedies').mockResolvedValue({ enabled: false, remedies: [] });
		const { container } = page();
		await waitFor(() => expect(container.querySelector('[data-state="disabled"]')).not.toBeNull());
		expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings');
		expect(container.querySelector('[data-remedy]')).toBeNull();
	});

	test('a failed load says so', async () => {
		vi.spyOn(api, 'getRemedies').mockRejectedValue(new Error('boom'));
		page();
		await waitFor(() => expect(screen.getByText('Could not load: boom')).toBeInTheDocument());
	});
});

describe('kill switch in the nav', () => {
	const nav = () =>
		render(
			<MemoryRouter>
				<Sidebar />
			</MemoryRouter>,
		);

	test('the entry sits between System and Settings when on', async () => {
		vi.spyOn(api, 'getConfig').mockResolvedValue({});
		nav();
		const link = await screen.findByRole('link', { name: 'System Patches' });
		expect(link).toHaveAttribute('href', '/changes');
		const labels = screen.getAllByRole('link').map(a => a.textContent);
		expect(labels.indexOf('System Patches')).toBe(labels.indexOf('System') + 1);
		expect(labels.indexOf('Settings')).toBe(labels.indexOf('System Patches') + 1);
	});

	test('the entry is absent when switched off, and leaves the moment Settings saves', async () => {
		vi.spyOn(api, 'getConfig').mockResolvedValue({ system_changes_enabled: 'true' });
		nav();
		await screen.findByRole('link', { name: 'System Patches' });
		act(() => setSystemChangesEnabled(false));
		expect(screen.queryByRole('link', { name: 'System Patches' })).not.toBeInTheDocument();
	});

	test('a stored false hides it once the config has resolved', async () => {
		const get = vi.spyOn(api, 'getConfig').mockResolvedValue({ system_changes_enabled: 'false' });
		nav();
		await waitFor(() => expect(get).toHaveBeenCalled());
		await act(async () => {
			await get.mock.results[0]!.value;
		});
		expect(useSystemChangesEnabledValue()).toBe(false);
		expect(screen.queryByRole('link', { name: 'System Patches' })).not.toBeInTheDocument();
	});

	test('an unreadable config shows the section rather than hiding it until a reload', async () => {
		vi.spyOn(api, 'getConfig').mockRejectedValue(new Error('500'));
		nav();
		await screen.findByRole('link', { name: 'System Patches' });
	});
});
