import { afterEach, describe, test, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LogLevels, ServiceLogLevel } from '@spinwatch/shared';
import { LogLevelCard, levelHelp } from './LogLevelCard';
import { api } from '../api';
import { ReportChangeContext, type VisitChange } from './settings/changes';

const atBoot: ServiceLogLevel = { stored: null, current: 'info', boot: 'info', applied: true };

const fresh: LogLevels = { core: atBoot, probe: atBoot };

beforeEach(() => {
	vi.restoreAllMocks();
	vi.spyOn(api, 'getLogLevels').mockResolvedValue(fresh);
});

function chosen(group: string): string | null {
	const options = within(screen.getByRole('radiogroup', { name: group })).getAllByRole('radio');
	return options.find(o => o.getAttribute('aria-checked') === 'true')?.textContent ?? null;
}

describe('LogLevelCard', () => {
	test('with nothing stored, each service sits on default and says what LOG_LEVEL gave it', async () => {
		render(<LogLevelCard />);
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
		render(<LogLevelCard />);
		const group = await screen.findByRole('radiogroup', { name: 'Probe log level' });
		await userEvent.click(within(group).getByRole('radio', { name: 'debug' }));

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
		render(<LogLevelCard />);
		const group = await screen.findByRole('radiogroup', { name: 'Core log level' });
		expect(chosen('Core log level')).toBe('debug');
		await userEvent.click(within(group).getByRole('radio', { name: 'default' }));
		expect(clear).toHaveBeenCalledWith('core');
		await waitFor(() => expect(chosen('Core log level')).toBe('default'));
	});

	test('a refused save is shown, not swallowed', async () => {
		vi.spyOn(api, 'setLogLevel').mockRejectedValue(new Error('level must be one of: debug, info, warn, error'));
		render(<LogLevelCard />);
		const group = await screen.findByRole('radiogroup', { name: 'Core log level' });
		await userEvent.click(within(group).getByRole('radio', { name: 'error' }));
		expect(await screen.findByText(/level must be one of/)).toBeInTheDocument();
	});

	test('a malformed body is a load error, not a crash', async () => {
		vi.spyOn(api, 'getLogLevels').mockResolvedValue([] as unknown as LogLevels);
		render(<LogLevelCard />);
		expect(await screen.findByText('Could not load log levels')).toBeInTheDocument();
	});
});

describe('when the reply to a new level is lost', () => {
	const debug: LogLevels = { ...fresh, core: { ...atBoot, stored: 'debug', current: 'debug' } };
	const report = vi.fn<(change: VisitChange) => void>();

	async function chooseDebug() {
		vi.spyOn(api, 'setLogLevel').mockRejectedValue(new TypeError('Failed to fetch'));
		render(
			<ReportChangeContext value={report}>
				<LogLevelCard />
			</ReportChangeContext>,
		);
		const group = await screen.findByRole('radiogroup', { name: 'Core log level' });
		await userEvent.click(within(group).getByRole('radio', { name: 'debug' }));
	}

	test('a stored level shows as applied, not as an error', async () => {
		vi.mocked(api.getLogLevels).mockResolvedValueOnce(fresh).mockResolvedValue(debug);
		await chooseDebug();
		await waitFor(() =>
			expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ value: 'debug', state: 'applied' })),
		);
		expect(chosen('Core log level')).toBe('debug');
		expect(screen.queryByRole('alert')).toBeNull();
	});

	test('a failed readback is unconfirmed until Retry finds the level stored', async () => {
		vi.mocked(api.getLogLevels)
			.mockResolvedValueOnce(fresh)
			.mockResolvedValueOnce([] as unknown as LogLevels)
			.mockResolvedValue(debug);
		await chooseDebug();
		const retry = await screen.findByRole('button', { name: 'Retry' });
		expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'unconfirmed' }));
		await userEvent.click(retry);
		await waitFor(() => expect(chosen('Core log level')).toBe('debug'));
		expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ value: 'debug', state: 'applied' }), 'refresh');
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
		const report = vi.fn<(change: VisitChange) => void>();
		render(
			<ReportChangeContext value={report}>
				<LogLevelCard />
			</ReportChangeContext>,
		);
		const group = await screen.findByRole('radiogroup', { name: 'Probe log level' });
		act(() => within(group).getByRole('radio', { name: 'debug' }).click());
		await waitFor(() =>
			expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ value: 'debug', state: 'waiting' })),
		);

		vi.spyOn(api, 'getLogLevels').mockResolvedValue({
			...fresh,
			probe: { ...stored, current: 'debug' },
		});
		await act(() => vi.advanceTimersByTimeAsync(5000));
		expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ value: 'debug', state: 'applied' }), 'refresh');
		expect(screen.getByText(/Running at debug/)).toBeInTheDocument();
	});

	test('a refresh asked for before the latest choice does not undo it', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const waiting: LogLevels = { ...fresh, probe: { ...atBoot, stored: 'warn', applied: false } };
		const get = vi.spyOn(api, 'getLogLevels').mockResolvedValueOnce(waiting);
		render(<LogLevelCard />);
		const group = await screen.findByRole('radiogroup', { name: 'Probe log level' });
		let answer!: (levels: LogLevels) => void;
		get.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
		await act(() => vi.advanceTimersByTimeAsync(5000));

		const applied = { ...atBoot, stored: 'debug' as const, current: 'debug' as const };
		vi.spyOn(api, 'setLogLevel').mockResolvedValue({ core: fresh.core, probe: applied, delivered: true });
		act(() => within(group).getByRole('radio', { name: 'debug' }).click());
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
