import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LogLevels, ServiceLogLevel } from '@spinwatch/shared';
import { LogLevelCard, isWaiting, levelHelp } from './LogLevelCard';
import { api } from '../api';

const atBoot = (level: 'info' | 'warn' = 'info'): ServiceLogLevel => ({
	stored: null,
	current: level,
	boot: level,
	report: 'ok',
});

const fresh: LogLevels = { core: atBoot(), probe: atBoot() };

beforeEach(() => {
	vi.restoreAllMocks();
	vi.spyOn(api, 'getLogLevels').mockResolvedValue(fresh);
});

function pressed(group: string): string | null {
	const buttons = within(screen.getByRole('group', { name: group })).getAllByRole('button');
	return buttons.find(b => b.getAttribute('aria-pressed') === 'true')?.textContent ?? null;
}

describe('LogLevelCard', () => {
	test('with nothing stored, each service sits on default and says what LOG_LEVEL gave it', async () => {
		render(<LogLevelCard />);
		await screen.findByRole('group', { name: 'Core log level' });
		expect(pressed('Core log level')).toBe('default');
		expect(pressed('Probe log level')).toBe('default');
		expect(screen.getAllByText(/Running at info, from the container's LOG_LEVEL \(info\)/)).toHaveLength(2);
	});

	test('choosing a probe level saves it and shows the result', async () => {
		const set = vi.spyOn(api, 'setLogLevel').mockResolvedValue({
			core: fresh.core,
			probe: { ...atBoot(), stored: 'debug', current: 'debug' },
			delivered: true,
		});
		render(<LogLevelCard />);
		const group = await screen.findByRole('group', { name: 'Probe log level' });
		await userEvent.click(within(group).getByRole('button', { name: 'debug' }));

		expect(set).toHaveBeenCalledWith('probe', 'debug');
		await waitFor(() => expect(pressed('Probe log level')).toBe('debug'));
		expect(pressed('Core log level')).toBe('default');
		expect(screen.getByText(/Running at debug\. Overrides the container's LOG_LEVEL \(info\)/)).toBeInTheDocument();
	});

	test('default clears the stored level', async () => {
		vi.spyOn(api, 'getLogLevels').mockResolvedValue({
			...fresh,
			core: { ...atBoot(), stored: 'debug', current: 'debug' },
		});
		const clear = vi.spyOn(api, 'clearLogLevel').mockResolvedValue({ ...fresh, delivered: true });
		render(<LogLevelCard />);
		const group = await screen.findByRole('group', { name: 'Core log level' });
		expect(pressed('Core log level')).toBe('debug');
		await userEvent.click(within(group).getByRole('button', { name: 'default' }));
		expect(clear).toHaveBeenCalledWith('core');
		await waitFor(() => expect(pressed('Core log level')).toBe('default'));
	});

	test('a refused save is shown, not swallowed', async () => {
		vi.spyOn(api, 'setLogLevel').mockRejectedValue(new Error('level must be one of: debug, info, warn, error'));
		render(<LogLevelCard />);
		const group = await screen.findByRole('group', { name: 'Core log level' });
		await userEvent.click(within(group).getByRole('button', { name: 'error' }));
		expect(await screen.findByText(/level must be one of/)).toBeInTheDocument();
	});
});

describe('LogLevelCard waiting for the probe', () => {
	beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
	afterEach(() => vi.useRealTimers());

	test('re-reads the levels until the probe runs at the saved one, then stops', async () => {
		const lagging: LogLevels = { ...fresh, probe: { ...atBoot(), stored: 'warn', current: 'info' } };
		const caughtUp: LogLevels = { ...fresh, probe: { ...atBoot(), stored: 'warn', current: 'warn' } };
		const get = vi
			.spyOn(api, 'getLogLevels')
			.mockResolvedValueOnce(lagging)
			.mockResolvedValueOnce(caughtUp)
			.mockResolvedValue(caughtUp);
		render(<LogLevelCard />);
		expect(
			await screen.findByText(/Saved as warn; waiting for the probe to take it \(running at info\)/),
		).toBeInTheDocument();

		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_000);
		});
		expect(await screen.findByText(/Running at warn\. Overrides/)).toBeInTheDocument();
		const calls = get.mock.calls.length;
		await act(async () => {
			await vi.advanceTimersByTimeAsync(15_000);
		});
		expect(get.mock.calls.length).toBe(calls);
	});
});

describe('LogLevelCard against a server without the route', () => {
	test('an unexpected body is a load error, not a crash', async () => {
		vi.spyOn(api, 'getLogLevels').mockResolvedValue([] as unknown as LogLevels);
		render(<LogLevelCard />);
		expect(await screen.findByText('Could not load log levels')).toBeInTheDocument();
	});
});

describe('levelHelp', () => {
	const unreachable: ServiceLogLevel = { stored: null, current: null, boot: null, report: 'unreachable' };
	const unreported: ServiceLogLevel = { ...unreachable, report: 'unreported' };

	test('tells a probe that is not answering apart from one too old to report', () => {
		expect(levelHelp(unreachable)).toMatch(/not answering, so its level is unknown/);
		expect(levelHelp({ ...unreachable, stored: 'debug' })).toMatch(/not answering, and gets it when it is back/);
		expect(levelHelp(unreported)).toMatch(/too old to report its level/);
		expect(levelHelp({ ...unreported, stored: 'debug' })).toMatch(/Saved as debug and sent; this probe is too old/);
	});

	test('a cleared level the probe has not dropped yet says it is going back to LOG_LEVEL', () => {
		const clearing: ServiceLogLevel = { stored: null, current: 'debug', boot: 'warn', report: 'ok' };
		expect(isWaiting(clearing)).toBe(true);
		expect(levelHelp(clearing)).toBe(
			"Back to the container's LOG_LEVEL (warn); waiting for the probe to take it (running at debug).",
		);
	});
});
