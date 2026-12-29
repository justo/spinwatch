import { describe, test, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
	test('shows a remedy as a card', async () => {
		vi.spyOn(api, 'getRemedies').mockResolvedValue({ enabled: true, remedies: [remedyFixture()] });
		const { container } = page();
		await waitFor(() => expect(container.querySelector('[data-remedy="truenas-spindown"]')).not.toBeNull());
	});

	test('a remedy not yet observed on a drive is still shown with its steps', async () => {
		vi.spyOn(api, 'getRemedies').mockResolvedValue({
			enabled: true,
			remedies: [remedyFixture({ offered: false, not_offered: 'No drive.', evidence: [] })],
		});
		const { container } = page();
		await waitFor(() => expect(container.querySelector('[data-remedy="truenas-spindown"]')).not.toBeNull());
		expect(container.querySelector('.sw-remedies__watching')).toBeNull();
		expect(container.querySelector('[data-artefact]')).not.toBeNull();
	});

	test('switched off in Settings: points there and renders no remedy', async () => {
		vi.spyOn(api, 'getRemedies').mockResolvedValue({ enabled: false, remedies: [] });
		const { container } = page();
		await waitFor(() => expect(container.querySelector('[data-state="disabled"]')).not.toBeNull());
		expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings#system-patches');
		expect(container.querySelector('[data-remedy]')).toBeNull();
	});

	test('a failed load says so and can be retried', async () => {
		vi.spyOn(api, 'getRemedies')
			.mockRejectedValueOnce(new Error('offline'))
			.mockResolvedValue({ enabled: false, remedies: [] });
		page();
		expect(await screen.findByRole('alert')).toHaveTextContent('Could not load system patches');
		fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(await screen.findByRole('link', { name: 'Settings' })).toBeInTheDocument();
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

describe('Patches page anchor (#418)', () => {
	const at = (hash: string) =>
		render(
			<MemoryRouter initialEntries={[`/changes${hash}`]}>
				<SystemChanges />
			</MemoryRouter>,
		);

	test('the spin-down card is the target of #truenas-spindown, and scrolls into view once loaded', async () => {
		const scroll = vi.fn();
		Element.prototype.scrollIntoView = scroll;
		let resolve!: (d: { enabled: boolean; remedies: ReturnType<typeof remedyFixture>[] }) => void;
		vi.spyOn(api, 'getRemedies').mockReturnValue(new Promise(r => (resolve = r)));
		const { container } = at('#truenas-spindown');
		expect(scroll).not.toHaveBeenCalled();
		resolve({ enabled: true, remedies: [remedyFixture()] });
		await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
		const card = container.querySelector('#truenas-spindown')!;
		expect(card).toHaveAttribute('data-remedy', 'truenas-spindown');
		expect(scroll.mock.contexts[0]).toBe(card);
	});

	test('switched off in Settings: no card, nothing to scroll to, no error', async () => {
		const scroll = vi.fn();
		Element.prototype.scrollIntoView = scroll;
		vi.spyOn(api, 'getRemedies').mockResolvedValue({ enabled: false, remedies: [] });
		const { container } = at('#truenas-spindown');
		await waitFor(() => expect(container.querySelector('[data-state="disabled"]')).not.toBeNull());
		expect(container.querySelector('#truenas-spindown')).toBeNull();
		expect(scroll).not.toHaveBeenCalled();
	});

	test('no hash, no scroll', async () => {
		const scroll = vi.fn();
		Element.prototype.scrollIntoView = scroll;
		vi.spyOn(api, 'getRemedies').mockResolvedValue({ enabled: true, remedies: [remedyFixture()] });
		const { container } = at('');
		await waitFor(() => expect(container.querySelector('#truenas-spindown')).not.toBeNull());
		expect(scroll).not.toHaveBeenCalled();
	});
});
