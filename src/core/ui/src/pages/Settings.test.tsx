import { describe, test, expect, vi, beforeEach } from 'vitest';
import { act, render, renderHook, screen, waitFor, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router';
import Settings from './Settings';
import { api } from '../api';
import { useStore } from '../store';
import { TimeFormatProvider } from '../hooks/useTimeFormat';
import { resetSystemChangesEnabledForTests, useSystemChangesEnabled } from '../hooks/useSystemChangesEnabled';
import { useUnsavedSettingsWarning } from '../hooks/useUnsavedSettingsWarning';

// Needs the auth context; covered on its own in AccountCard.test.tsx.
vi.mock('../components/AccountCard', () => ({ AccountCard: () => null }));

const TRACING_OFF = { requested: false, effective: { state: 'off' as const, since_ms: null } };
const AT_BOOT = { stored: null, current: 'info' as const, boot: 'info' as const, applied: true };

beforeEach(() => {
	vi.restoreAllMocks();
	resetSystemChangesEnabledForTests();
	useStore.getState().dropSettingsEdits();
	useStore.setState({ settingsReplaced: false });
	Element.prototype.scrollIntoView = vi.fn();
	vi.spyOn(api, 'getConfig').mockResolvedValue({
		poll_interval_seconds: '30',
		retention_days: '0',
		continuous_attribution_enabled: 'true',
	});
	vi.spyOn(api, 'getPoolMonitoring').mockResolvedValue([]);
	vi.spyOn(api, 'getEnhancedTracing').mockResolvedValue(TRACING_OFF);
	vi.spyOn(api, 'getLogLevels').mockResolvedValue({ core: AT_BOOT, probe: AT_BOOT });
	vi.spyOn(api, 'getApiKeys').mockResolvedValue([]);
	vi.spyOn(api, 'getPlatformStatus').mockResolvedValue({ credential: null, probe: null });
	vi.spyOn(api, 'getRemedyWriteKey').mockResolvedValue({ configured: false });
});

function page(hash = '') {
	return render(
		<TimeFormatProvider>
			<MemoryRouter initialEntries={[`/settings${hash}`]}>
				<Link to="/elsewhere">Elsewhere</Link>
				<Link to="/settings">Back to Settings</Link>
				<Routes>
					<Route path="/settings" element={<Settings />} />
					<Route path="/elsewhere" element={<p>Another page</p>} />
				</Routes>
			</MemoryRouter>
		</TimeFormatProvider>,
	);
}

const panel = () => screen.getByRole('region', { name: 'Changes' });
const list = (name: string) => within(panel()).queryByRole('list', { name })?.textContent ?? null;
const open = (name: string) =>
	userEvent.click(within(screen.getByRole('navigation', { name: 'Settings sections' })).getByRole('link', { name }));

async function field(name: string) {
	const input = screen.getByRole('spinbutton', { name });
	await waitFor(() => expect(input).toBeEnabled());
	return input;
}

async function type(name: string, value: string) {
	const input = await field(name);
	await userEvent.clear(input);
	if (value) await userEvent.type(input, value);
	return input;
}

describe('Settings: what has been saved and what has not (#719)', () => {
	test('a tracing switch and a polling edit in one visit are told apart from any section', async () => {
		vi.spyOn(api, 'setEnhancedTracing').mockResolvedValue({
			requested: true,
			effective: { state: 'on', since_ms: 1000 },
		});
		const patch = vi.spyOn(api, 'patchConfig').mockResolvedValue({ ok: true });
		page();
		await type('Poll interval', '60');
		expect(screen.getByText('Not saved · was 30 seconds')).toBeInTheDocument();

		await open('Attribution');
		const tracing = await screen.findByRole('switch', { name: 'Enhanced tracing' });
		await waitFor(() => expect(tracing).toBeEnabled());
		await userEvent.click(tracing);

		await waitFor(() => expect(list('Changed this visit')).toBe('Enhanced tracing on · applied'));
		expect(list('Unsaved')).toBe('Poll interval 30 seconds → 60 seconds');
		expect(patch).not.toHaveBeenCalled();
		expect(screen.getByRole('link', { name: /^Monitoring.*unsaved changes/ })).toBeInTheDocument();

		await userEvent.click(within(panel()).getByRole('button', { name: 'Save 1 change' }));
		expect(await within(panel()).findByRole('status')).toHaveTextContent('Saved 1 change');
		expect(patch).toHaveBeenCalledExactlyOnceWith({ poll_interval_seconds: '60' });
		expect(list('Unsaved')).toBeNull();
		expect(list('Changed this visit')).toBe('Poll interval 60 seconds · savedEnhanced tracing on · applied');
		expect(panel()).toHaveFocus();
	});

	test('a tracing refresh does not bring back a cleared list', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			const on = { requested: true, effective: { state: 'on' as const, since_ms: 1000 } };
			vi.spyOn(api, 'setEnhancedTracing').mockResolvedValue(on);
			page('#attribution');
			const toggle = await screen.findByRole('switch', { name: 'Enhanced tracing' });
			await waitFor(() => expect(toggle).toBeEnabled());
			vi.mocked(api.getEnhancedTracing).mockResolvedValue(on);
			await act(async () => toggle.click());
			expect(list('Changed this visit')).toContain('Enhanced tracing');
			fireEvent.click(screen.getByRole('button', { name: 'Clear list' }));
			await act(() => vi.advanceTimersByTimeAsync(6000));
			expect(api.getEnhancedTracing).toHaveBeenCalledTimes(2);
			expect(list('Changed this visit')).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	test('returning during a save waits for the new values before allowing another edit', async () => {
		let finish!: () => void;
		vi.spyOn(api, 'patchConfig').mockImplementation(
			() =>
				new Promise(resolve => {
					finish = () => resolve({ ok: true });
				}),
		);
		page();
		await type('Poll interval', '60');
		await userEvent.click(screen.getByRole('button', { name: 'Save 1 change' }));
		await userEvent.click(screen.getByRole('link', { name: 'Elsewhere' }));
		await userEvent.click(screen.getByRole('link', { name: 'Back to Settings' }));
		expect(screen.getByRole('spinbutton', { name: 'Poll interval' })).toHaveAttribute('readonly');
		vi.mocked(api.getConfig).mockResolvedValue({ poll_interval_seconds: '60' });
		await act(async () => finish());
		expect(await field('Poll interval')).toHaveValue(60);
		expect(list('Unsaved')).toBeNull();
	});

	test('one Save covers every section it lists, and nothing else', async () => {
		const patch = vi.spyOn(api, 'patchConfig').mockResolvedValue({ ok: true });
		page();
		await type('Poll interval', '45');
		await open('Data');
		await type('Drive history', '90');
		expect(list('Unsaved')).toContain('Drive history forever → 90 days');
		await userEvent.click(screen.getByRole('button', { name: 'Save 2 changes' }));
		await waitFor(() =>
			expect(patch).toHaveBeenCalledExactlyOnceWith({ poll_interval_seconds: '45', retention_days: '90' }),
		);
	});

	test('Enter saves nothing while another section has edits, and says to check the list', async () => {
		const patch = vi.spyOn(api, 'patchConfig').mockResolvedValue({ ok: true });
		page('#data');
		await type('Drive history', '30');
		await open('Monitoring');
		const poll = await type('Poll interval', '45');
		const status = within(panel()).getByRole('status');

		await userEvent.type(poll, '{Enter}');
		expect(patch).not.toHaveBeenCalled();
		expect(panel()).toHaveFocus();
		expect(status).toHaveTextContent('Not saved yet: some changes are in other sections.');

		await type('Poll interval', '60');
		expect(status).not.toHaveTextContent('Not saved yet');

		await userEvent.type(poll, '{Enter}');
		expect(status).toHaveTextContent('Not saved yet');
		await userEvent.click(screen.getByRole('button', { name: 'Save 2 changes' }));
		expect(patch).toHaveBeenCalledExactlyOnceWith({ poll_interval_seconds: '60', retention_days: '30' });
		await waitFor(() => expect(status).toHaveTextContent(/^Saved 2 changes$/));
	});

	test('typing the stored value back leaves nothing to save', async () => {
		page();
		await type('Poll interval', '60');
		await type('Poll interval', '30');
		expect(within(panel()).getByRole('status')).toHaveTextContent('No unsaved changes');
	});

	test('Discard restores the stored values', async () => {
		const patch = vi.spyOn(api, 'patchConfig');
		page();
		const input = await type('Poll interval', '60');
		await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
		expect(input).toHaveValue(30);
		expect(patch).not.toHaveBeenCalled();
	});

	test('a failed save says why, keeps the edits, and can be tried again', async () => {
		vi.spyOn(api, 'patchConfig').mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ok: true });
		page();
		const input = await type('Poll interval', '60');
		await userEvent.type(input, '{Enter}');
		expect(await within(panel()).findByRole('alert')).toHaveTextContent('Save failed: offline');
		expect(input).toHaveValue(60);
		expect(list('Unsaved')).toContain('Poll interval');

		await userEvent.click(screen.getByRole('button', { name: 'Save 1 change' }));
		expect(await screen.findByText('Saved')).toBeInTheDocument();
		expect(within(panel()).queryByRole('alert')).toBeNull();
	});

	test('a lost reply cannot hide an active retention limit or prevent restoring forever', async () => {
		const patch = vi
			.spyOn(api, 'patchConfig')
			.mockRejectedValueOnce(new Error('offline'))
			.mockResolvedValue({ ok: true });
		page('#data');
		const input = await type('Drive history', '30');
		vi.mocked(api.getConfig).mockResolvedValue({ retention_days: '30' });
		await userEvent.click(screen.getByRole('button', { name: 'Save 1 change' }));
		await waitFor(() => expect(list('Changed this visit')).toBe('Drive history 30 days · saved'));
		expect(list('Unsaved')).toBeNull();
		expect(input).toHaveValue(30);
		await type('Drive history', '0');
		await userEvent.click(screen.getByRole('button', { name: 'Save 1 change' }));
		expect(patch).toHaveBeenLastCalledWith({ retention_days: '0' });
	});

	test('Discard after a partial save keeps the committed field and restores the other one', async () => {
		vi.spyOn(api, 'patchConfig').mockRejectedValue(new Error('write interrupted'));
		page('#data');
		const history = await type('Drive history', '30');
		const sessions = await type('Activity sessions', '1');
		vi.mocked(api.getConfig).mockResolvedValue({ retention_days: '30', continuous_retention_days: '14' });
		await userEvent.click(screen.getByRole('button', { name: 'Save 2 changes' }));
		expect(await within(panel()).findByRole('alert')).toHaveTextContent('write interrupted');
		expect(list('Unsaved')).toBe('Activity sessions 14 days → 1 day');
		expect(list('Changed this visit')).toBe('Drive history 30 days · saved');
		await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
		expect(history).toHaveValue(30);
		expect(sessions).toHaveValue(14);
	});

	test('when confirmation is unavailable Discard never restores a stale limit', async () => {
		vi.spyOn(api, 'patchConfig').mockRejectedValue(new Error('offline'));
		page('#data');
		const history = await type('Drive history', '30');
		vi.mocked(api.getConfig).mockRejectedValue(new Error('unreachable'));
		await userEvent.click(screen.getByRole('button', { name: 'Save 1 change' }));
		await screen.findByRole('button', { name: 'Retry' });
		expect(history).toHaveValue(30);
		await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
		expect(history).toBeDisabled();
		expect(history).toHaveValue(null);
		vi.mocked(api.getConfig).mockResolvedValue({ retention_days: '30' });
		await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await waitFor(() => expect(history).toHaveValue(30));
	});

	test('a number the server would refuse is not sent, and Save leads back to it', async () => {
		const patch = vi.spyOn(api, 'patchConfig');
		page();
		const input = await type('Poll interval', '');
		expect(input).toBeInvalid();
		expect(input).toHaveAccessibleDescription('Enter a whole number from 1 to 86,400');
		await open('Data');
		await type('Drive history', '90');
		await userEvent.click(screen.getByRole('button', { name: 'Save 2 changes' }));
		await waitFor(() => expect(input).toHaveFocus());
		expect(input).toBeVisible();
		expect(patch).not.toHaveBeenCalled();
	});

	test('edits survive leaving Settings, and closing the tab asks first', async () => {
		renderHook(() => useUnsavedSettingsWarning());
		const asks = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
		page();
		await type('Poll interval', '60');
		await userEvent.click(screen.getByRole('link', { name: 'Elsewhere' }));
		expect(screen.getByText('Another page')).toBeInTheDocument();
		expect(asks()).toBe(true);
		await userEvent.click(screen.getByRole('link', { name: 'Back to Settings' }));
		expect(await field('Poll interval')).toHaveValue(60);
		await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
		expect(asks()).toBe(false);
	});
});

describe('Settings: switches apply on use', () => {
	test('pressing the option already selected changes and reports nothing', async () => {
		const clear = vi.spyOn(api, 'clearLogLevel');
		page('#account');
		const time = within(screen.getByRole('radiogroup', { name: 'Time format' }));
		await userEvent.click(time.getByRole('radio', { checked: true }));
		await open('Diagnostics');
		const level = await screen.findByRole('radiogroup', { name: 'Core log level' });
		await userEvent.click(within(level).getByRole('radio', { name: 'default' }));

		expect(clear).not.toHaveBeenCalled();
		expect(list('Changed this visit')).toBeNull();
	});

	test('System Patches switched off is stored and hides the section at once', async () => {
		const patch = vi.spyOn(api, 'patchConfig').mockResolvedValue({ ok: true });
		const shared = renderHook(() => useSystemChangesEnabled());
		page('#truenas');
		const toggle = await screen.findByRole('switch', { name: 'Show System Patches' });
		await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
		await waitFor(() => expect(shared.result.current).toBe(true));

		await userEvent.click(toggle);
		expect(patch).toHaveBeenCalledExactlyOnceWith({ system_changes_enabled: 'false' });
		await waitFor(() => expect(shared.result.current).toBe(false));
		expect(toggle).toHaveAttribute('aria-checked', 'false');
		expect(list('Changed this visit')).toBe('Show System Patches off · applied');
	});

	test('a switch confirmed after a lost reply updates the shared setting and leaves drafts alone', async () => {
		vi.spyOn(api, 'patchConfig').mockRejectedValue(new Error('lost reply'));
		const shared = renderHook(() => useSystemChangesEnabled());
		page();
		await type('Poll interval', '60');
		await open('TrueNAS');
		vi.mocked(api.getConfig).mockResolvedValue({ system_changes_enabled: 'false' });
		const toggle = screen.getByRole('switch', { name: 'Show System Patches' });
		await userEvent.click(toggle);
		await waitFor(() => expect(shared.result.current).toBe(false));
		expect(toggle).toHaveAttribute('aria-checked', 'false');
		expect(list('Changed this visit')).toBe('Show System Patches off · applied');
		expect(list('Unsaved')).toBe('Poll interval 30 seconds → 60 seconds');
	});

	test('a switch with no reply or readback is unconfirmed, and Retry loads the stored value', async () => {
		vi.spyOn(api, 'patchConfig').mockRejectedValue(new Error('lost reply'));
		page('#pool-activity');
		const toggle = screen.getByRole('switch', { name: 'Track pool activity' });
		await waitFor(() => expect(toggle).toBeEnabled());
		vi.mocked(api.getConfig).mockRejectedValue(new Error('unreachable'));
		await userEvent.click(toggle);
		const retry = await screen.findByRole('button', { name: 'Retry' });
		expect(list('Changed this visit')).toContain('could not confirm');
		expect(toggle).toBeDisabled();
		vi.mocked(api.getConfig).mockResolvedValue({ continuous_attribution_enabled: 'false' });
		await userEvent.click(retry);
		await waitFor(() => expect(toggle).toBeEnabled());
		expect(toggle).toHaveAttribute('aria-checked', 'false');
		await waitFor(() => expect(list('Changed this visit')).toBe('Track pool activity off · applied'));
	});

	test('reloading after a failed number save waits for an outstanding switch write', async () => {
		let finish!: () => void;
		vi.spyOn(api, 'patchConfig')
			.mockImplementationOnce(
				() =>
					new Promise(resolve => {
						finish = () => resolve({ ok: true });
					}),
			)
			.mockRejectedValueOnce(new Error('offline'));
		page();
		await type('Poll interval', '60');
		await open('Attribution');
		const toggle = screen.getByRole('switch', { name: 'Track pool activity' });
		await userEvent.click(toggle);
		const read = vi.mocked(api.getConfig).mockClear().mockRejectedValueOnce(new Error('offline'));
		await userEvent.click(screen.getByRole('button', { name: 'Save 1 change' }));
		expect(await within(panel()).findByRole('alert')).toHaveTextContent('Could not confirm');
		expect(read).toHaveBeenCalledTimes(1);
		read.mockResolvedValue({ continuous_attribution_enabled: 'false', poll_interval_seconds: '30' });
		await act(async () => finish());
		await waitFor(() => expect(toggle).toBeEnabled());
		expect(toggle).toHaveAttribute('aria-checked', 'false');
		expect(list('Changed this visit')).toBe('Track pool activity off · applied');
		expect(list('Unsaved')).toBe('Poll interval 30 seconds → 60 seconds');
	});

	test('a refused switch stays where it was and says so on the card and in the panel', async () => {
		vi.spyOn(api, 'patchConfig').mockRejectedValue(new Error('offline'));
		page('#pool-activity');
		const toggle = await screen.findByRole('switch', { name: 'Track pool activity' });
		await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
		await userEvent.click(toggle);
		expect(await screen.findByRole('alert')).toHaveTextContent('Not changed: offline');
		expect(toggle).toHaveAttribute('aria-checked', 'true');
		expect(list('Changed this visit')).toBe('Track pool activity off · not applied (offline)');
	});

	test('with activity tracking off its intervals are idle, except one with an unsaved edit', async () => {
		vi.spyOn(api, 'patchConfig').mockResolvedValue({ ok: true });
		page('#attribution');
		await type('Sample interval', '20');
		await userEvent.click(screen.getByRole('switch', { name: 'Track pool activity' }));
		await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'Session gap' })).toBeDisabled());
		expect(screen.getByRole('spinbutton', { name: 'Sample interval' })).toBeEnabled();
	});
});

describe('Settings: sections', () => {
	test.each([
		['', 'Monitoring'],
		['#diagnostics', 'Diagnostics'],
		['#system-patches', 'TrueNAS'],
		['#retention_days', 'Data'],
		['#nonsense', 'Monitoring'],
	])('%s opens %s', async (hash, name) => {
		page(hash);
		await field('Poll interval').catch(() => undefined);
		expect(screen.getByRole('link', { name })).toHaveAttribute('aria-current', 'true');
		expect(document.querySelectorAll('[data-section]:not([hidden])')).toHaveLength(1);
		expect(screen.getByRole('region', { name })).toBeVisible();
	});
});

describe('Settings: stored write key follows the connection', () => {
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

	test('a pending connection stays separate from numeric changes without exposing the key', async () => {
		vi.mocked(api.getPlatformStatus).mockResolvedValue(connected);
		const patch = vi.spyOn(api, 'patchConfig').mockResolvedValue({ ok: true });
		const asks = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
		page('#truenas');
		await screen.findByText('Connected');
		expect(asks()).toBe(false);
		const input = screen.getByLabelText('API key');
		await userEvent.type(input, 'example-only');
		expect(asks()).toBe(true);
		expect(panel()).toHaveTextContent('Unsaved TrueNAS connection');
		expect(panel()).not.toHaveTextContent('example-only');
		await open('Monitoring');
		expect(screen.getByRole('link', { name: /^TrueNAS.*unsaved changes/ })).toBeInTheDocument();
		await type('Poll interval', '55');
		expect(within(panel()).getByRole('status')).toHaveTextContent('1 unsaved number · Unsaved TrueNAS connection');
		await userEvent.click(screen.getByRole('button', { name: 'Save 1 change' }));
		expect(patch).toHaveBeenCalledExactlyOnceWith({ poll_interval_seconds: '55' });
		expect(panel()).toHaveTextContent('Unsaved TrueNAS connection');
		await userEvent.click(within(panel()).getByRole('link', { name: 'TrueNAS connection' }));
		expect(input).toHaveFocus();
		await userEvent.clear(input);
		expect(within(panel()).getByRole('status')).toHaveTextContent('No unsaved changes');
		expect(asks()).toBe(false);
	});

	test.each([
		{ open: 'Reset', confirm: 'Erase everything', method: 'resetDatabase' as const },
		{ open: 'Import', confirm: 'Replace database', method: 'importDatabase' as const },
	])('$open reloads past a key draft only once it has succeeded', async ({ open: button, confirm, method }) => {
		vi.mocked(api.getPlatformStatus).mockResolvedValue(connected);
		HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
			this.open = true;
		});
		const operation = vi.spyOn(api, method).mockRejectedValueOnce(new Error('busy'));
		const asks = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
		const askedOnReload: boolean[] = [];
		vi.spyOn(window.location, 'reload').mockImplementation(() => void askedOnReload.push(asks()));
		page('#truenas');
		await screen.findByText('Connected');
		await userEvent.type(screen.getByLabelText('API key'), 'example-only');

		await open('Data');
		await userEvent.click(screen.getByRole('button', { name: button }));
		const dialog = within(document.querySelector('dialog[open]') as HTMLElement);
		if (method === 'importDatabase') {
			await userEvent.upload(document.querySelector('input[type="file"]') as HTMLInputElement, new File(['x'], 'a.db'));
		}
		await userEvent.click(dialog.getByRole('button', { name: confirm }));
		await dialog.findByText('busy');
		expect(asks()).toBe(true);

		operation.mockResolvedValue({ ok: true } as never);
		await userEvent.click(dialog.getByRole('button', { name: confirm }));
		await waitFor(() => expect(askedOnReload).toEqual([false]));
	});

	test('testing a key never replays a previous numeric save, even on rejection and retry', async () => {
		vi.mocked(api.getPlatformStatus).mockResolvedValue(connected);
		vi.spyOn(api, 'patchConfig').mockResolvedValue({ ok: true });
		let rejectKey!: (reason: Error) => void;
		vi.spyOn(api, 'savePlatformCredential')
			.mockImplementationOnce(() => new Promise((_, reject) => (rejectKey = reject)))
			.mockResolvedValue({ ok: true, credential, delivered: true });
		page();
		await type('Poll interval', '60');
		await userEvent.click(screen.getByRole('button', { name: 'Save 1 change' }));
		const headline = within(panel()).getByRole('status');
		expect(headline).toHaveTextContent('Saved 1 change');
		await open('TrueNAS');
		const input = screen.getByLabelText('API key');
		await userEvent.type(input, 'example-only');
		const submit = screen.getByRole('button', { name: 'Replace and test' });
		await userEvent.click(submit);
		expect(headline).toHaveTextContent('Testing TrueNAS connection');
		expect(panel()).not.toHaveTextContent('example-only');
		expect(submit).toHaveFocus();
		await act(async () => rejectKey(new Error('Key rejected')));
		expect(await screen.findByRole('alert')).toHaveTextContent('Key rejected');
		expect(headline).toHaveTextContent('Unsaved TrueNAS connection');
		expect(input).toHaveValue('example-only');
		await userEvent.clear(input);
		expect(headline).toHaveTextContent('No unsaved changes');
		await userEvent.type(input, 'retry-only');
		await userEvent.click(submit);
		expect(await screen.findByText('Key saved and installed on the probe.')).toHaveAttribute('role', 'status');
		expect(headline).toHaveTextContent('No unsaved changes');
		expect(input).toHaveValue('');
	});

	test('forgetting the connection removes the deleted key row', async () => {
		const status = vi.spyOn(api, 'getPlatformStatus').mockResolvedValue(connected);
		const getKey = vi.spyOn(api, 'getRemedyWriteKey').mockResolvedValue(key);
		vi.spyOn(api, 'deletePlatformCredential').mockImplementation(async () => {
			getKey.mockResolvedValue({ configured: false });
			status.mockResolvedValue({ credential: null, probe: connected.probe });
			return { ok: true, delivered: true };
		});
		page('#truenas');
		await screen.findByText('writer');
		await screen.findByText('Connected');
		fireEvent.click(screen.getByRole('button', { name: 'Forget' }));
		fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
		await waitFor(() => expect(document.querySelector('[data-section="stored-write-key"]')).toBeNull());
	});
});

describe('Settings: a failed load (#528)', () => {
	test('says so and retries, and leaves the rest of Settings working', async () => {
		vi.spyOn(api, 'getConfig')
			.mockRejectedValueOnce(new Error('GET /api/config: 502'))
			.mockResolvedValueOnce({ poll_interval_seconds: '30' });
		page();
		expect(await screen.findByRole('alert')).toHaveTextContent('GET /api/config: 502');
		expect(screen.getByRole('spinbutton', { name: 'Poll interval' })).toBeDisabled();
		await open('Attribution');
		await waitFor(() => expect(screen.getByRole('switch', { name: 'Enhanced tracing' })).toBeEnabled());

		await open('Monitoring');
		await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(await field('Poll interval')).toHaveValue(30);
		expect(screen.queryByRole('alert')).toBeNull();
	});

	test('still lists and saves edits kept from before', async () => {
		useStore.getState().setSettingsEdit('poll_interval_seconds', '60');
		vi.spyOn(api, 'getConfig').mockRejectedValue(new Error('GET /api/config: 502'));
		const patch = vi.spyOn(api, 'patchConfig').mockResolvedValue({ ok: true });
		page();
		await screen.findByRole('alert');
		expect(list('Unsaved')).toBe('Poll interval 60 seconds');
		await userEvent.click(screen.getByRole('button', { name: 'Save 1 change' }));
		expect(patch).toHaveBeenCalledExactlyOnceWith({ poll_interval_seconds: '60' });
		await waitFor(() => expect(api.getConfig).toHaveBeenCalledTimes(2));
		expect(screen.getByRole('spinbutton', { name: 'Heartbeat interval' })).toHaveValue(null);
	});
});
