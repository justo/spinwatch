import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, renderHook, screen, waitFor, fireEvent } from '@testing-library/react';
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

describe('Settings: Patches kill switch', () => {
	test('switching it off saves the key and hides the section at once', async () => {
		vi.spyOn(api, 'getConfig').mockResolvedValue({});
		const patch = vi.spyOn(api, 'patchConfig').mockResolvedValue(undefined as never);
		const shared = renderHook(() => useSystemChangesEnabled());
		render(
			<TimeFormatProvider>
				<Settings />
			</TimeFormatProvider>,
		);
		const toggle = await screen.findByRole('switch', { name: 'Show System Patches' });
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
		expect(await screen.findByRole('switch', { name: 'Show System Patches' })).toHaveAttribute('aria-checked', 'false');
	});
});

describe('Settings: stored write key follows connection changes', () => {
	const credential = {
		configured: true as const,
		host: 'host.docker.internal',
		username: 'reader',
		tlsSkipVerify: true,
		mechanism: 'auto' as const,
		updatedAt: 1,
		revision: 1,
	};
	const connected = { credential, probe: { state: 'connected' as const, key_configured: true, capabilities: [] } };
	const key = { configured: true as const, username: 'writer', updated_at: 1 };

	test('changing the address pauses the row and switching back resumes it', async () => {
		vi.spyOn(api, 'getConfig').mockResolvedValue({});
		const status = vi.spyOn(api, 'getPlatformStatus').mockResolvedValue(connected);
		const getKey = vi.spyOn(api, 'getRemedyWriteKey').mockResolvedValue(key);
		vi.spyOn(api, 'savePlatformCredential').mockImplementation(async input => {
			const next = { ...credential, host: input.host };
			status.mockResolvedValue({ ...connected, credential: next });
			getKey.mockResolvedValue(input.host === credential.host ? key : { ...key, paused_for: credential.host });
			return { ok: true, credential: next, delivered: true };
		});
		render(
			<TimeFormatProvider>
				<Settings />
			</TimeFormatProvider>,
		);
		await screen.findByText('writer');
		await screen.findByText('Connected');
		fireEvent.change(screen.getByPlaceholderText('host.docker.internal'), { target: { value: 'other-nas' } });
		fireEvent.change(screen.getByPlaceholderText('1-…'), { target: { value: 'demo-read-key' } });
		fireEvent.click(screen.getByRole('button', { name: 'Replace and test' }));
		fireEvent.click(await screen.findByRole('button', { name: 'Change address' }));
		await waitFor(() =>
			expect(document.querySelector('[data-section="stored-write-key"]')).toHaveTextContent(
				'Paused: it was entered for host.docker.internal.',
			),
		);
		await screen.findByRole('button', { name: 'Replace and test' });
		fireEvent.change(screen.getByPlaceholderText('host.docker.internal'), { target: { value: credential.host } });
		fireEvent.change(screen.getByPlaceholderText('1-…'), { target: { value: 'demo-read-key' } });
		fireEvent.click(screen.getByRole('button', { name: 'Replace and test' }));
		await waitFor(() =>
			expect(document.querySelector('[data-section="stored-write-key"]')).not.toHaveTextContent('Paused:'),
		);
	});

	test('forgetting the connection removes the deleted key row', async () => {
		vi.spyOn(api, 'getConfig').mockResolvedValue({});
		const status = vi.spyOn(api, 'getPlatformStatus').mockResolvedValue(connected);
		const getKey = vi.spyOn(api, 'getRemedyWriteKey').mockResolvedValue(key);
		vi.spyOn(api, 'deletePlatformCredential').mockImplementation(async () => {
			getKey.mockResolvedValue({ configured: false });
			status.mockResolvedValue({ credential: null, probe: connected.probe });
			return { ok: true, delivered: true };
		});
		render(
			<TimeFormatProvider>
				<Settings />
			</TimeFormatProvider>,
		);
		await screen.findByText('writer');
		await screen.findByText('Connected');
		fireEvent.click(screen.getByRole('button', { name: 'Forget' }));
		fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
		await waitFor(() => expect(document.querySelector('[data-section="stored-write-key"]')).toBeNull());
	});
});

describe('Settings: a failed load (#528)', () => {
	test('says so and retries, rather than loading forever', async () => {
		const get = vi.spyOn(api, 'getConfig').mockRejectedValueOnce(new Error('GET /api/config: 502'));
		get.mockResolvedValueOnce({});
		render(
			<TimeFormatProvider>
				<Settings />
			</TimeFormatProvider>,
		);
		expect(await screen.findByRole('alert')).toHaveTextContent('GET /api/config: 502');
		fireEvent.click(screen.getByRole('button', { name: /retry/i }));
		expect(await screen.findByRole('switch', { name: 'Show System Patches' })).toBeInTheDocument();
	});
});

describe('Settings: a failed save', () => {
	test('reports the failure and keeps the edits', async () => {
		vi.spyOn(api, 'getConfig').mockResolvedValue({});
		vi.spyOn(api, 'patchConfig').mockRejectedValue(new Error('offline'));
		render(
			<TimeFormatProvider>
				<Settings />
			</TimeFormatProvider>,
		);
		const toggle = await screen.findByRole('switch', { name: 'Show System Patches' });
		await userEvent.click(toggle);
		await userEvent.click(screen.getByRole('button', { name: 'Save' }));
		expect(await screen.findByText('Save failed')).toHaveAttribute('role', 'alert');
		expect(screen.getByRole('switch', { name: 'Show System Patches' })).toHaveAttribute('aria-checked', 'false');
	});
});
