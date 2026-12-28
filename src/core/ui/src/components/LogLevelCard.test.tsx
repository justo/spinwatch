import { afterEach, describe, test, expect, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LogLevels, ServiceLogLevel } from '@spinwatch/shared';
import { levelHelp } from './LogLevelCard';
import { api } from '../api';
import { page, list, saveChange } from '../test/settings';

const atBoot: ServiceLogLevel = { stored: null, current: 'info', boot: 'info', applied: true };

const fresh: LogLevels = { core: atBoot, probe: atBoot };

function chosen(group: string): string | null {
	const options = within(screen.getByRole('radiogroup', { name: group })).getAllByRole('radio');
	return options.find(o => o.getAttribute('aria-checked') === 'true')?.textContent ?? null;
}

describe('LogLevelCard', () => {
	test('with nothing stored, each service sits on default and says what LOG_LEVEL gave it', async () => {
		page('#diagnostics');
		await screen.findByRole('radiogroup', { name: 'Core log level' });
		expect(chosen('Core log level')).toBe('default');
		expect(chosen('Probe log level')).toBe('default');
		expect(screen.getAllByText(/Running at info, from the container's LOG_LEVEL \(info\)/)).toHaveLength(2);
	});

	test('choosing a probe level saves it and shows the result', async () => {
		const set = vi.spyOn(api, 'setLogLevel').mockResolvedValue({
			core: fresh.core,
			probe: { ...atBoot, stored: 'debug', current: 'debug' },
			delivered: true,
		});
		page('#diagnostics');
		const group = await screen.findByRole('radiogroup', { name: 'Probe log level' });
		await userEvent.click(within(group).getByRole('radio', { name: 'debug' }));
		expect(set).not.toHaveBeenCalled();
		await saveChange();
		expect(set).toHaveBeenCalledWith('probe', 'debug');
		await waitFor(() => expect(chosen('Probe log level')).toBe('debug'));
		expect(chosen('Core log level')).toBe('default');
		expect(screen.getByText(/Running at debug\. Overrides the container's LOG_LEVEL \(info\)/)).toBeInTheDocument();
	});

	test('default clears the stored level', async () => {
		vi.spyOn(api, 'getLogLevels').mockResolvedValue({
			...fresh,
			core: { ...atBoot, stored: 'debug', current: 'debug' },
		});
		const clear = vi.spyOn(api, 'clearLogLevel').mockResolvedValue({ ...fresh, delivered: true });
		page('#diagnostics');
		const group = await screen.findByRole('radiogroup', { name: 'Core log level' });
		expect(chosen('Core log level')).toBe('debug');
		await userEvent.click(within(group).getByRole('radio', { name: 'default' }));
		expect(clear).not.toHaveBeenCalled();
		await saveChange();
		expect(clear).toHaveBeenCalledWith('core');
		await waitFor(() => expect(chosen('Core log level')).toBe('default'));
	});

	test('a refused save is shown, not swallowed', async () => {
		vi.spyOn(api, 'setLogLevel').mockRejectedValue(new Error('level must be one of: debug, info, warn, error'));
		page('#diagnostics');
		const group = await screen.findByRole('radiogroup', { name: 'Core log level' });
		await userEvent.click(within(group).getByRole('radio', { name: 'error' }));
		await saveChange();
		expect(await screen.findByText(/level must be one of/)).toBeInTheDocument();
	});

	test('a malformed body is a load error, not a crash', async () => {
		vi.spyOn(api, 'getLogLevels').mockResolvedValue([] as unknown as LogLevels);
		page('#diagnostics');
		expect(await screen.findByText('Could not load log levels')).toBeInTheDocument();
	});
});

describe('when the reply to a new level is lost', () => {
	const debug: LogLevels = { ...fresh, core: { ...atBoot, stored: 'debug', current: 'debug' } };

	async function chooseDebug() {
		vi.spyOn(api, 'setLogLevel').mockRejectedValue(new TypeError('Failed to fetch'));
		page('#diagnostics');
		const group = await screen.findByRole('radiogroup', { name: 'Core log level' });
		await userEvent.click(within(group).getByRole('radio', { name: 'debug' }));
		await saveChange();
	}

	test('a stored level shows as applied, not as an error', async () => {
		vi.mocked(api.getLogLevels).mockResolvedValueOnce(fresh).mockResolvedValue(debug);
		await chooseDebug();
		expect(list('Changed this visit')).toContain('debug · applied');
		expect(chosen('Core log level')).toBe('debug');
		expect(screen.queryByRole('alert')).toBeNull();
	});

	test('a failed readback is unconfirmed until Retry finds the level stored', async () => {
		vi.mocked(api.getLogLevels)
			.mockResolvedValueOnce(fresh)
			.mockResolvedValueOnce([] as unknown as LogLevels)
			.mockResolvedValueOnce([] as unknown as LogLevels)
			.mockResolvedValue(debug);
		await chooseDebug();
		const retry = await screen.findByRole('button', { name: 'Retry' });
		expect(list('Unsaved')).toContain('Core log level');
		await userEvent.click(retry);
		await waitFor(() => expect(chosen('Core log level')).toBe('debug'));
		expect(list('Unsaved')).toBeNull();
		expect(list('Changed this visit')).toContain('Core log level debug · applied');
	});
});

describe('a level the probe has not taken yet', () => {
	afterEach(() => vi.useRealTimers());

	test('is reported as waiting, then as applied once the probe has it, without a reload', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const stored = { ...atBoot, stored: 'debug' as const };
		vi.spyOn(api, 'setLogLevel').mockResolvedValue({
			core: fresh.core,
			probe: { ...stored, applied: false },
			delivered: false,
		});
		page('#diagnostics');
		const group = await screen.findByRole('radiogroup', { name: 'Probe log level' });
		act(() => within(group).getByRole('radio', { name: 'debug' }).click());
		await saveChange();
		expect(list('Changed this visit')).toContain('debug · saved, not applied yet');
		vi.spyOn(api, 'getLogLevels').mockResolvedValue({
			...fresh,
			probe: { ...stored, current: 'debug' },
		});
		await act(() => vi.advanceTimersByTimeAsync(5000));
		expect(list('Changed this visit')).toContain('debug · applied');
		expect(screen.getByText(/Running at debug/)).toBeInTheDocument();
	});

	test('a refresh asked for before the latest choice does not undo it', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const waiting: LogLevels = { ...fresh, probe: { ...atBoot, stored: 'warn', applied: false } };
		const get = vi.spyOn(api, 'getLogLevels').mockResolvedValueOnce(waiting);
		page('#diagnostics');
		const group = await screen.findByRole('radiogroup', { name: 'Probe log level' });
		let answer!: (levels: LogLevels) => void;
		get.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
		await act(() => vi.advanceTimersByTimeAsync(5000));

		const applied = { ...atBoot, stored: 'debug' as const, current: 'debug' as const };
		vi.spyOn(api, 'setLogLevel').mockResolvedValue({ core: fresh.core, probe: applied, delivered: true });
		act(() => within(group).getByRole('radio', { name: 'debug' }).click());
		await saveChange();
		await waitFor(() => expect(chosen('Probe log level')).toBe('debug'));
		await act(async () => answer(waiting));
		expect(chosen('Probe log level')).toBe('debug');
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
