import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PoolMonitoring } from '@spinwatch/shared';
import { PoolsCard, poolHelp } from './PoolsCard';
import { api } from '../api';

const pools: PoolMonitoring[] = [
	{ pool: 'boot-pool', state: 'flash_only', drives: 0, health: 'ONLINE', access: 'unavailable' },
	{ pool: 'pool2', state: 'monitored', drives: 1, health: 'ONLINE', access: 'not_added' },
	{ pool: 'tank', state: 'monitored', drives: 2, health: 'ONLINE', access: 'watched' },
];

beforeEach(() => {
	vi.restoreAllMocks();
	vi.spyOn(api, 'getPoolMonitoring').mockResolvedValue(pools);
});

describe('PoolsCard', () => {
	test('a flash-only pool cannot be switched', async () => {
		render(<PoolsCard />);
		const boot = await screen.findByRole('switch', { name: 'Monitor boot-pool' });
		expect(boot).toBeDisabled();
		expect(boot).toHaveAttribute('aria-checked', 'false');
		expect(screen.getByRole('switch', { name: 'Monitor tank' })).toHaveAttribute('aria-checked', 'true');
	});

	test('switching a pool off saves it and shows the new state', async () => {
		const set = vi
			.spyOn(api, 'setPoolMonitored')
			.mockResolvedValue(pools.map(p => (p.pool === 'tank' ? { ...p, state: 'disabled' as const } : p)));
		render(<PoolsCard />);
		await userEvent.click(await screen.findByRole('switch', { name: 'Monitor tank' }));

		expect(set).toHaveBeenCalledWith('tank', false);
		await waitFor(() =>
			expect(screen.getByRole('switch', { name: 'Monitor tank' })).toHaveAttribute('aria-checked', 'false'),
		);
		expect(screen.getByText(/Not monitored/)).toBeInTheDocument();
	});

	test('a refused save shows the server reason', async () => {
		vi.spyOn(api, 'setPoolMonitored').mockRejectedValue(new Error('tank has no spinning drives to monitor'));
		render(<PoolsCard />);
		await userEvent.click(await screen.findByRole('switch', { name: 'Monitor tank' }));
		expect(await screen.findByText('tank has no spinning drives to monitor')).toBeInTheDocument();
	});
});

describe('poolHelp', () => {
	test('an unmounted pool is still monitored, only unattributed', () => {
		expect(poolHelp(pools[1]!)).toBe(
			'1 drive · ONLINE · wakes cannot be attributed until it is added to the app (see System)',
		);
	});
});
