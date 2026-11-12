import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Settings from './Settings';
import { api } from '../api';
import { TimeFormatProvider } from '../hooks/useTimeFormat';
import { resetSystemChangesEnabledForTests, useSystemChangesEnabled } from '../hooks/useSystemChangesEnabled';

// Needs the auth context; covered on its own in AccountCard.test.tsx.
vi.mock('../components/AccountCard', () => ({ AccountCard: () => null }));

beforeEach(() => {
	vi.restoreAllMocks();
	resetSystemChangesEnabledForTests();
});

describe('Settings: System changes kill switch', () => {
	test('switching it off saves the key and hides the section at once', async () => {
		vi.spyOn(api, 'getConfig').mockResolvedValue({});
		const patch = vi.spyOn(api, 'patchConfig').mockResolvedValue(undefined as never);
		const shared = renderHook(() => useSystemChangesEnabled());
		render(
			<TimeFormatProvider>
				<Settings />
			</TimeFormatProvider>,
		);
		const toggle = await screen.findByRole('switch', { name: 'Show System changes' });
		expect(toggle).toHaveAttribute('aria-checked', 'true');
		await waitFor(() => expect(shared.result.current).toBe(true));

		await userEvent.click(toggle);
		await userEvent.click(screen.getByRole('button', { name: 'Save' }));

		await waitFor(() => expect(patch).toHaveBeenCalled());
		expect(patch.mock.calls[0]![0]).toMatchObject({ system_changes_enabled: 'false' });
		await waitFor(() => expect(shared.result.current).toBe(false));
	});

	test('a stored false reads as off', async () => {
		vi.spyOn(api, 'getConfig').mockResolvedValue({ system_changes_enabled: 'false' });
		render(
			<TimeFormatProvider>
				<Settings />
			</TimeFormatProvider>,
		);
		expect(await screen.findByRole('switch', { name: 'Show System changes' })).toHaveAttribute('aria-checked', 'false');
	});
});
