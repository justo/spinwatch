import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test, vi } from 'vitest';
import type { Disk } from '../api';
import { HOUR } from '../components/timeline/lib/timeWindow';
import { useStore } from '../store';
import Dashboard from './Dashboard';

test('refreshes the 24-hour fleet history when every pool timeline is hidden', async () => {
	vi.useFakeTimers();
	const before = useStore.getState();
	const start = Date.now();
	const drive = { id: 1, device: '/dev/sdz', pool: 'tank', current_tier: 'sleep' } as Disk;
	const watchSeries = vi.fn<typeof before.watchSeries>();
	useStore.setState({
		dashboard: { ...before.dashboard, hiddenPools: ['tank'] },
		dashboardSync: 'synced',
		dataAsOf: start,
		drives: { 1: drive },
		watchSeries,
	});

	const view = render(
		<MemoryRouter>
			<Dashboard />
		</MemoryRouter>,
	);
	try {
		expect(screen.getByText('Every pool is hidden in dashboard settings.')).toBeInTheDocument();
		expect(screen.getByText('ASLEEP · 24H')).toBeInTheDocument();
		await act(async () => vi.advanceTimersByTimeAsync(30_000));
		expect(watchSeries).toHaveBeenLastCalledWith(expect.any(String), [expect.objectContaining({ id: 1 })], {
			start: start + 30_000 - 24 * HOUR,
			end: start + 30_000,
		});
	} finally {
		view.unmount();
		useStore.setState(before);
		vi.useRealTimers();
	}
});
