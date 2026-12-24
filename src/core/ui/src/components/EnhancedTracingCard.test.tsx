import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api } from '../api';
import { EnhancedTracingCard } from './EnhancedTracingCard';
import { ReportChangeContext, type VisitChange } from './settings/changes';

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

		render(<EnhancedTracingCard />);
		const toggle = await screen.findByRole('switch', { name: 'Enhanced tracing' });
		expect(toggle).toHaveAttribute('aria-checked', 'false');
		await userEvent.click(toggle);
		expect(save).toHaveBeenCalledWith(true);
		expect(await screen.findByText(/^Requested on · Effective on/)).toBeInTheDocument();
		expect(toggle).toHaveAttribute('aria-checked', 'true');

		await userEvent.click(toggle);
		expect(clear).toHaveBeenCalledOnce();
		expect(await screen.findByText(/^Requested off · Effective off/)).toBeInTheDocument();
	});

	test('shows when the saved request cannot be applied by the probe', async () => {
		vi.spyOn(api, 'getEnhancedTracing').mockResolvedValue({
			requested: true,
			effective: { state: 'unsupported', since_ms: null },
		});
		render(<EnhancedTracingCard />);
		expect(await screen.findByText('Requested on · Effective unsupported')).toBeInTheDocument();
	});

	test('a saved request counts as applied only once the probe is tracing', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const off = { state: 'off' as const, since_ms: null };
		const get = vi.spyOn(api, 'getEnhancedTracing').mockResolvedValue({ requested: false, effective: off });
		vi.spyOn(api, 'setEnhancedTracing').mockResolvedValue({ requested: true, effective: off });
		const report = vi.fn<(change: VisitChange) => void>();
		const last = () => report.mock.lastCall?.[0];
		render(
			<ReportChangeContext value={report}>
				<EnhancedTracingCard />
			</ReportChangeContext>,
		);
		const toggle = await screen.findByRole('switch', { name: 'Enhanced tracing' });
		await waitFor(() => expect(toggle).toBeEnabled());
		expect(report).not.toHaveBeenCalled();
		act(() => toggle.click());
		await waitFor(() => expect(last()).toMatchObject({ value: 'on', state: 'waiting' }));

		get.mockResolvedValue({ requested: true, effective: { state: 'failed', since_ms: null, reason: 'no BTF' } });
		await act(() => vi.advanceTimersByTimeAsync(5000));
		expect(last()).toMatchObject({ state: 'failed', note: 'no BTF' });

		get.mockResolvedValue({ requested: true, effective: { state: 'on', since_ms: 1000 } });
		await act(() => vi.advanceTimersByTimeAsync(5000));
		expect(last()).toMatchObject({ state: 'applied' });
	});

	test('a failed request stays failed until a refresh confirms the requested state', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		vi.spyOn(api, 'getEnhancedTracing').mockResolvedValue({
			requested: false,
			effective: { state: 'off', since_ms: null },
		});
		vi.spyOn(api, 'setEnhancedTracing').mockRejectedValue(new Error('offline'));
		const report = vi.fn<(change: VisitChange) => void>();
		render(
			<ReportChangeContext value={report}>
				<EnhancedTracingCard />
			</ReportChangeContext>,
		);
		const toggle = await screen.findByRole('switch', { name: 'Enhanced tracing' });
		await waitFor(() => expect(toggle).toBeEnabled());
		act(() => toggle.click());
		expect(await screen.findByRole('alert')).toHaveTextContent('Not changed: offline');
		await act(() => vi.advanceTimersByTimeAsync(6000));
		expect(report.mock.lastCall?.[0]).toMatchObject({ value: 'on', state: 'failed', note: 'offline' });
		expect(toggle).toHaveAttribute('aria-checked', 'false');
		vi.mocked(api.getEnhancedTracing).mockResolvedValue({
			requested: true,
			effective: { state: 'on', since_ms: 1000 },
		});
		await act(() => vi.advanceTimersByTimeAsync(5000));
		expect(report.mock.lastCall?.[0]).toMatchObject({ value: 'on', state: 'applied' });
		expect(toggle).toHaveAttribute('aria-checked', 'true');
		expect(screen.queryByRole('alert')).toBeNull();
	});
});
