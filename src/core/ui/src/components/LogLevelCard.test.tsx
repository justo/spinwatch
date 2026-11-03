import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LogLevels, ServiceLogLevel } from '@spinwatch/shared';
import { LogLevelCard, levelHelp } from './LogLevelCard';
import { api } from '../api';

const atBoot: ServiceLogLevel = { stored: null, current: 'info', boot: 'info', applied: true };

const fresh: LogLevels = { core: atBoot, probe: atBoot };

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
			probe: { ...atBoot, stored: 'debug', current: 'debug' },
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
			core: { ...atBoot, stored: 'debug', current: 'debug' },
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

	test('a malformed body is a load error, not a crash', async () => {
		vi.spyOn(api, 'getLogLevels').mockResolvedValue([] as unknown as LogLevels);
		render(<LogLevelCard />);
		expect(await screen.findByText('Could not load log levels')).toBeInTheDocument();
	});
});

describe('levelHelp', () => {
	const unreachable: ServiceLogLevel = { stored: null, current: null, boot: null, applied: false };

	test('a probe whose /info cannot be read says so', () => {
		expect(levelHelp(unreachable)).toBe('The probe is not answering.');
		expect(levelHelp({ ...unreachable, stored: 'debug' })).toBe('Saved as debug; the probe is not answering.');
	});

	test('a level not applied yet says what it is running at instead', () => {
		const pending: ServiceLogLevel = { stored: 'warn', current: 'info', boot: 'info', applied: false };
		expect(levelHelp(pending)).toBe('Saved as warn; not applied yet (running at info).');
		const clearing: ServiceLogLevel = { stored: null, current: 'debug', boot: 'warn', applied: false };
		expect(levelHelp(clearing)).toBe("Back to the container's LOG_LEVEL (warn); not applied yet (running at debug).");
	});
});
