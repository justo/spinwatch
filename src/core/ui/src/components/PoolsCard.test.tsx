import { describe, test, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PoolMonitoring } from '@spinwatch/shared';
import { poolHelp } from './PoolsCard';
import { api, HttpError } from '../api';
import { useStore } from '../store';
import { page, list, panel, saveChange } from '../test/settings';

const pools: PoolMonitoring[] = [
	{ pool: 'boot-pool', state: 'flash_only', drives: 0, health: 'ONLINE' },
	{ pool: 'pool2', state: 'monitored', drives: 1, health: 'ONLINE' },
	{ pool: 'tank', state: 'monitored', drives: 2, health: 'ONLINE' },
];

beforeEach(() => {
	vi.spyOn(api, 'getPoolMonitoring').mockResolvedValue(pools);
});

describe('PoolsCard', () => {
	test('a flash-only pool cannot be switched', async () => {
		page('#monitoring');
		const boot = await screen.findByRole('switch', { name: 'Monitor boot-pool' });
		expect(boot).toBeDisabled();
		expect(boot).toHaveAttribute('aria-checked', 'false');
		expect(screen.getByRole('switch', { name: 'Monitor tank' })).toHaveAttribute('aria-checked', 'true');
	});

	test('switching a pool off saves it and shows the new state', async () => {
		const set = vi
			.spyOn(api, 'setPoolMonitored')
			.mockResolvedValue(pools.map(p => (p.pool === 'tank' ? { ...p, state: 'disabled' as const } : p)));
		page('#monitoring');
		await userEvent.click(await screen.findByRole('switch', { name: 'Monitor tank' }));
		expect(api.setPoolMonitored).not.toHaveBeenCalled();
		await saveChange();

		expect(set).toHaveBeenCalledWith('tank', false);
		await waitFor(() =>
			expect(screen.getByRole('switch', { name: 'Monitor tank' })).toHaveAttribute('aria-checked', 'false'),
		);
		expect(screen.getByText(/Not monitored/)).toBeInTheDocument();
	});

	test('a refused save shows the server reason', async () => {
		vi.spyOn(api, 'setPoolMonitored').mockRejectedValue(new Error('tank has no spinning drives to monitor'));
		page('#monitoring');
		await userEvent.click(await screen.findByRole('switch', { name: 'Monitor tank' }));
		expect(api.setPoolMonitored).not.toHaveBeenCalled();
		await saveChange();
		expect(await screen.findByText('Save failed: tank has no spinning drives to monitor')).toBeInTheDocument();
	});

	describe('when the reply to a switch is lost', () => {
		const off = pools.map(p => (p.pool === 'tank' ? { ...p, state: 'disabled' as const } : p));

		async function switchTankOff() {
			vi.spyOn(api, 'setPoolMonitored').mockRejectedValue(new TypeError('Failed to fetch'));
			page('#monitoring');
			await userEvent.click(await screen.findByRole('switch', { name: 'Monitor tank' }));
			expect(api.setPoolMonitored).not.toHaveBeenCalled();
			await saveChange();
		}

		test('a stored change shows as applied, not as an error', async () => {
			vi.mocked(api.getPoolMonitoring).mockResolvedValueOnce(pools).mockResolvedValue(off);
			await switchTankOff();
			expect(list('Changed this visit')).toContain('not monitored · applied');
			expect(screen.getByRole('switch', { name: 'Monitor tank' })).toHaveAttribute('aria-checked', 'false');
			expect(screen.queryByRole('alert')).toBeNull();
		});

		test('a failed readback is unconfirmed, and Retry loads the stored state', async () => {
			vi.mocked(api.getPoolMonitoring)
				.mockResolvedValueOnce(pools)
				.mockRejectedValueOnce(new Error('unreachable'))
				.mockRejectedValueOnce(new Error('still offline'))
				.mockResolvedValue(off);
			await switchTankOff();
			expect(list('Unsaved')).toContain('Pool tank');
			await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
			await waitFor(() => expect(list('Unsaved')).toBeNull());
			expect(await screen.findByRole('switch', { name: 'Monitor tank' })).toHaveAttribute('aria-checked', 'false');
		});
	});
});

describe('switching on a disabled pool that has been exported', () => {
	const exported: PoolMonitoring = { pool: 'tank', state: 'disabled', drives: 0, health: null };
	const others = pools.filter(p => p.pool !== 'tank');
	const unknownPool = () => new HttpError('unknown pool: tank', 404);

	async function switchTankOn() {
		page('#monitoring');
		await userEvent.click(await screen.findByRole('switch', { name: 'Monitor tank' }));
		await saveChange();
	}

	beforeEach(() => {
		vi.mocked(api.getPoolMonitoring)
			.mockResolvedValueOnce([...others, exported])
			.mockResolvedValue(others);
	});

	test.each([
		['the pool leaves the list', others],
		['no pools are left', []],
		['only SSDs are left in it', [...others, { ...exported, state: 'flash_only' as const }]],
	])('is saved when %s', async (_name, reply) => {
		const set = vi.spyOn(api, 'setPoolMonitored').mockResolvedValue(reply);
		await switchTankOn();
		expect(set).toHaveBeenCalledExactlyOnceWith('tank', true);
		expect(list('Changed this visit')).toContain('Pool tank monitoring exclusion removed');
		expect(within(panel()).getByRole('status')).toHaveTextContent('Saved 1 change');
		expect(list('Unsaved')).toBeNull();
		expect(screen.queryByRole('alert')).toBeNull();
	});

	test('is saved when the reply is lost and the readback no longer lists it', async () => {
		vi.spyOn(api, 'setPoolMonitored').mockRejectedValue(new TypeError('Failed to fetch'));
		await switchTankOn();
		expect(within(panel()).getByRole('status')).toHaveTextContent('Saved 1 change');
		expect(list('Unsaved')).toBeNull();
	});

	test('is not saved when Core refuses the request as an unknown pool', async () => {
		vi.spyOn(api, 'setPoolMonitored').mockRejectedValue(unknownPool());
		await switchTankOn();
		expect(within(panel()).getByRole('alert')).toHaveTextContent('Save failed: unknown pool: tank');
		expect(list('Unsaved')).toContain('Pool tank');
	});

	describe('when the reply and the readback are both lost', () => {
		beforeEach(() => {
			vi.mocked(api.getPoolMonitoring)
				.mockReset()
				.mockResolvedValueOnce([...others, exported])
				.mockRejectedValueOnce(new Error('unreachable'))
				.mockRejectedValueOnce(new Error('still offline'))
				.mockResolvedValue(others);
			vi.spyOn(api, 'setPoolMonitored')
				.mockRejectedValueOnce(new TypeError('Failed to fetch'))
				.mockRejectedValue(unknownPool());
		});

		test('a later load can confirm the change after navigating away and back', async () => {
			await switchTankOn();
			await screen.findByRole('button', { name: 'Retry' });
			await userEvent.click(screen.getByRole('link', { name: 'Elsewhere' }));
			await userEvent.click(screen.getByRole('link', { name: 'Back to Settings' }));
			await screen.findByRole('switch', { name: 'Monitor pool2' });
			await waitFor(() => expect(list('Unsaved')).toBeNull());
		});

		test('a later load without the pool settles the edit', async () => {
			await switchTankOn();
			expect(within(panel()).getByRole('alert')).toHaveTextContent('Could not confirm the save.');
			expect(list('Unsaved')).toContain('Pool tank');
			await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
			await waitFor(() => expect(list('Unsaved')).toBeNull());
		});

		test('saving again settles the edit although Core no longer knows the pool', async () => {
			await switchTankOn();
			await screen.findByRole('button', { name: 'Retry' });
			await saveChange();
			expect(within(panel()).getByRole('status')).toHaveTextContent('Saved 1 change');
			expect(list('Unsaved')).toBeNull();
		});
	});

	test('leaves an edit that failed in the same save pending', async () => {
		vi.spyOn(api, 'setPoolMonitored').mockImplementation(async pool => {
			if (pool === 'pool2') throw new HttpError('the database is locked', 500);
			return others;
		});
		page('#monitoring');
		await userEvent.click(await screen.findByRole('switch', { name: 'Monitor tank' }));
		await userEvent.click(screen.getByRole('switch', { name: 'Monitor pool2' }));
		await userEvent.click(screen.getByRole('button', { name: 'Save 2 changes' }));
		expect(await within(panel()).findByRole('alert')).toHaveTextContent('Save failed: the database is locked');
		expect(useStore.getState().settingsEdits).toEqual({ 'pool:pool2': 'false' });
	});
});

test('switching off a pool that has left the list is a failure, not a save', async () => {
	vi.mocked(api.getPoolMonitoring).mockResolvedValueOnce(pools).mockResolvedValue([]);
	vi.spyOn(api, 'setPoolMonitored').mockRejectedValue(new HttpError('unknown pool: tank', 404));
	page('#monitoring');
	await userEvent.click(await screen.findByRole('switch', { name: 'Monitor tank' }));
	await saveChange();
	expect(within(panel()).getByRole('alert')).toHaveTextContent('Save failed: unknown pool: tank');
	expect(list('Unsaved')).toContain('Pool tank');
});

test('a failed load can be retried', async () => {
	vi.spyOn(api, 'getPoolMonitoring').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(pools);
	page('#monitoring');
	expect(await screen.findByRole('alert')).toHaveTextContent('Could not load pools');
	await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
	expect(await screen.findByRole('switch', { name: 'Monitor tank' })).toBeEnabled();
	expect(screen.queryByRole('alert')).toBeNull();
});

describe('poolHelp', () => {
	test('a monitored pool shows its drive count and health', () => {
		expect(poolHelp(pools[1]!)).toBe('1 drive · ONLINE');
	});
});
