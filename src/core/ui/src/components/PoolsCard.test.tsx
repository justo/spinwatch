import { describe, test, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PoolMonitoring } from '@spinwatch/shared';
import { poolHelp } from './PoolsCard';
import { api } from '../api';
import { page, list, saveChange } from '../test/settings';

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
