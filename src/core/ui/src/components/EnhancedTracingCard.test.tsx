import { afterEach, describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api } from '../api';
import { EnhancedTracingCard } from './EnhancedTracingCard';

afterEach(() => vi.restoreAllMocks());

describe('enhanced tracing Settings', () => {
	test('saves the requested state and displays a separate probe result', async () => {
		vi.spyOn(api, 'getEnhancedTracing').mockResolvedValue({
			requested: false,
			effective: { state: 'off', since_ms: null },
		});
		const save = vi.spyOn(api, 'setEnhancedTracing').mockResolvedValue({
			requested: true,
			effective: { state: 'partial', since_ms: 1000, reason: 'Waiting to verify TXG writer capture' },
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
		expect(await screen.findByText(/^Requested on · Effective partial/)).toBeInTheDocument();
		expect(toggle).toHaveAttribute('aria-checked', 'true');
		expect(screen.getByText('Waiting to verify TXG writer capture')).toBeInTheDocument();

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
});
