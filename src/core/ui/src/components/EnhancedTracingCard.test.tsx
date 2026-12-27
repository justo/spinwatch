import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api } from '../api';
import { page, list, saveChange } from '../test/settings';

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('enhanced tracing Settings', () => {
	test('saves the requested state and displays a separate probe result', async () => {
		vi.spyOn(api, 'getEnhancedTracing').mockResolvedValue({
			requested: false,
			effective: { state: 'off', since_ms: null },
		});
		const save = vi.spyOn(api, 'setEnhancedTracing').mockResolvedValue({
			requested: true,
			effective: { state: 'on', since_ms: 1000 },
		});
		const clear = vi.spyOn(api, 'clearEnhancedTracing').mockResolvedValue({
			requested: false,
			effective: { state: 'off', since_ms: 1000 },
		});

		page('#attribution');
		const toggle = await screen.findByRole('switch', { name: 'Enhanced tracing' });
		expect(toggle).toHaveAttribute('aria-checked', 'false');
		await waitFor(() => expect(toggle).toBeEnabled());
		await userEvent.click(toggle);
		expect(save).not.toHaveBeenCalled();
		await saveChange();
		expect(save).toHaveBeenCalledWith(true);
		expect(await screen.findByText(/^Requested on · Effective on/)).toBeInTheDocument();
		expect(toggle).toHaveAttribute('aria-checked', 'true');

		await userEvent.click(toggle);
		expect(clear).not.toHaveBeenCalled();
		await saveChange();
		expect(clear).toHaveBeenCalledOnce();
		expect(await screen.findByText(/^Requested off · Effective off/)).toBeInTheDocument();
	});

	test('shows when the saved request cannot be applied by the probe', async () => {
		vi.spyOn(api, 'getEnhancedTracing').mockResolvedValue({
			requested: true,
			effective: { state: 'unsupported', since_ms: null },
		});
		page('#attribution');
		expect(await screen.findByText('Requested on · Effective unsupported')).toBeInTheDocument();
	});

	test('a saved request counts as applied only once the probe is tracing', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const off = { state: 'off' as const, since_ms: null };
		const get = vi.spyOn(api, 'getEnhancedTracing').mockResolvedValue({ requested: false, effective: off });
		vi.spyOn(api, 'setEnhancedTracing').mockResolvedValue({ requested: true, effective: off });

		page('#attribution');
		const toggle = await screen.findByRole('switch', { name: 'Enhanced tracing' });
		await waitFor(() => expect(toggle).toBeEnabled());
		expect(list('Changed this visit')).toBeNull();
		act(() => toggle.click());
		await saveChange();
		await waitFor(() => expect(list('Changed this visit')).toContain('on · saved, not applied yet'));

		get.mockResolvedValue({ requested: true, effective: { state: 'failed', since_ms: null, reason: 'no BTF' } });
		await act(() => vi.advanceTimersByTimeAsync(5000));
		expect(list('Changed this visit')).toContain('not applied (no BTF)');

		get.mockResolvedValue({ requested: true, effective: { state: 'on', since_ms: 1000 } });
		await act(() => vi.advanceTimersByTimeAsync(5000));
		expect(list('Changed this visit')).toContain('on · applied');
	});

	test('a failed request stays failed until a refresh confirms the requested state', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		vi.spyOn(api, 'getEnhancedTracing').mockResolvedValue({
			requested: false,
			effective: { state: 'off', since_ms: null },
		});
		vi.spyOn(api, 'setEnhancedTracing').mockRejectedValue(new Error('offline'));
		page('#attribution');
		const toggle = await screen.findByRole('switch', { name: 'Enhanced tracing' });
		await waitFor(() => expect(toggle).toBeEnabled());
		act(() => toggle.click());
		await saveChange();
		expect(await screen.findByRole('alert')).toHaveTextContent('Save failed: offline');
		await act(() => vi.advanceTimersByTimeAsync(6000));
		expect(list('Unsaved')).toContain('Enhanced tracing off → on');
		expect(toggle).toBeChecked();
		vi.mocked(api.getEnhancedTracing).mockResolvedValue({
			requested: true,
			effective: { state: 'on', since_ms: 1000 },
		});
		await act(() => vi.advanceTimersByTimeAsync(5000));
		expect(list('Unsaved')).toBeNull();
		expect(list('Changed this visit')).toContain('Enhanced tracing on · applied');
		expect(toggle).toHaveAttribute('aria-checked', 'true');
		expect(screen.queryByRole('alert')).toBeNull();
	});
});
